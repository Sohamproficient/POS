'use strict';

// Test only. Pipe "tarebench cart-inputs" in and pass stdout to "tarebench cart-check".
// Exercise the same quantity field, jQuery, manager, parser and bridge as the sale.
// The port, retry clock and Electron link are simulated. No device or database I/O.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setImmediate: flush } = require('node:timers/promises');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const read = file => readFileSync(join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const modules = 'frontend/static/script/js/modules/js/';

class Port extends EventEmitter {
    constructor({ path }) { super(); this.path = path; }
    open(done) { this.isOpen = true; done(); }
    close(done) { this.isOpen = false; this.emit('close'); done?.(); }
    receive(frame) { this.emit('data', Buffer.from(frame, 'ascii')); }
}

function makeManager(events, clock) {
    const win = {
        isDestroyed: () => false,
        webContents: { send: (name, value) => events.emit(name, value) },
    };
    const mod = { exports: {} };
    vm.runInNewContext(read('src/hardware-manager.js'), {
        module: mod, exports: mod.exports, Buffer, console: { log() {}, warn() {}, error() {} },
        Date: class extends Date { static now() { return 100000 + clock.ms; } },
        setTimeout: (run, delay) => ({ run, delay }), clearTimeout() {}, setInterval, clearInterval,
        require(id) {
            if (id === 'serialport') return { SerialPort: Port };
            if (id === 'electron') return { BrowserWindow: { getAllWindows: () => [win] } };
            if (['./scale-parser', './scale-options', './scale-tcp-port'].includes(id)) return require('../src/' + id.slice(2));
            return id.startsWith('.') ? {} : require(id);
        },
    });
    const manager = new mod.exports.HardwareManager();
    manager.setMainWindow(win);
    return manager;
}

async function replay({ format, steps }) {
    assert.equal(format, 'tarebench/cart/1');
    assert.equal(steps.length, 13);
    const clock = { ms: 0 };
    const events = new EventEmitter();
    const manager = makeManager(events, clock);
    const dom = new JSDOM(`
        <table><tbody id="sales_new_items_tbody"><tr id="touch_row_7">
        <td><input name="addSalesLineItemQty" value="1"></td>
        </tr></tbody></table><span id="trackInventory_7">true</span><span id="negativeStock_7">false</span>`,
        { runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
    const w = dom.window;
    const input = w.document.querySelector('input');
    const writes = [], snapshots = [];
    let oldPort, retryAt, failure;
    try {
        w.electronAPI = { hardware: {
            onUsbData(fn) { events.on('usb-data', fn); return () => events.off('usb-data', fn); },
            broadcastWeight: () => manager.broadcastLastWeight(),
        } };
        w.PosnicPro = {
            local: { get: () => '{"hardware_weight_machine_enable":true}' },
            alert(kind) { if (kind === 'error') failure = new Error('Scale read failed'); },
            sales: { quantity: { textOnChange: (...args) => writes.push(args) } },
        };
        w.eval(read('frontend/static/script/js/jquery.min.js'));
        w.eval(read(modules + 'weight-bridge.js'));
        const sales = read(modules + 'sales.js');
        const start = sales.indexOf('PosnicPro.sales.readWeightFromMachine = async function');
        const end = sales.indexOf('\n};', start);
        assert.ok(start >= 0 && end > start, 'Check the sales handler location');
        w.eval(sales.slice(start, end + 3));
        input.focus();
        assert.ok((await manager.connectPort('COM7')).success);
        for (const { ms, action, grams, frame } of steps) {
            assert.ok(Number.isSafeInteger(ms) && ms >= clock.ms);
            clock.ms = ms;
            switch (action) {
                case 'weigh':
                    if (frame) manager.currentPort.receive(frame);
                    w.PosnicPro.sales.readWeightFromMachine().catch(err => { failure = err; });
                    break;
                case 'disconnect':
                    oldPort = manager.currentPort;
                    oldPort.close();
                    retryAt = ms + manager.reconnectTimer.delay;
                    break;
                case 'type':
                    input.value = (grams / 1000).toFixed(3);
                    input.dispatchEvent(new w.Event('input', { bubbles: true }));
                    break;
                case 'reconnect':
                    assert.equal(ms, retryAt);
                    await manager.reconnectTimer.run();
                    assert.ok(manager.isConnected());
                    break;
                case 'retired': oldPort.receive(frame); break;
                case 'frame': manager.currentPort.receive(frame); break;
                default: throw new Error('Unsupported cart action');
            }
            await flush();
            if (failure) throw failure;
            assert.match(input.value, /^\d+(?:\.\d{1,3})?$/);
            for (const args of writes) assert.deepEqual(args, ['7', 'true', 'false']);
            snapshots.push({ ms, grams: Math.round(Number(input.value) * 1000), writes: writes.length });
        }
        assert.equal(events.listenerCount('usb-data'), 0);
        return snapshots;
    } finally {
        dom.window.close();
        await manager.disconnectPort();
    }
}

module.exports = { replay };

if (require.main === module) {
    (async () => {
        const chunks = [];
        let size = 0;
        for await (const chunk of process.stdin) {
            size += chunk.length;
            if (size > 64000) throw new Error('Cart input exceeds 64 KB');
            chunks.push(chunk);
        }
        const rows = await replay(JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')));
        console.log(JSON.stringify(rows, null, 2));
    })().catch(err => { console.error(err.message); process.exitCode = 2; });
}
