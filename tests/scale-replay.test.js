'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { replay } = require('./replay-scale-cart');
const inputs = require('./scale-replay.inputs.json');

// The fixture contains only events. This test runs without TareBench installed.
// Regenerate with TareBench 0.7.0 using tarebench cart-inputs > tests/scale-replay.inputs.json.
test('scale retries respect manual quantities and reject retired-port callbacks in the selected cart row', async () => {
    const rows = await replay(inputs);
    const expected = [
        [500, 1], [500, 1], [500, 1], [750, 1], [750, 1], [750, 1],
        [750, 1], // 330 g after reconnect cannot undo a typed 750 g.
        [330, 2], // A new weigh press can use the settled 330 g.
        [330, 2], [330, 2], [330, 2], [330, 2], // Ignore late 999 g.
        [620, 3], // A fresh reading still satisfies the pending request.
    ];
    assert.equal(rows.length, expected.length);
    rows.forEach(({ ms, grams, writes }, i) => {
        assert.deepEqual([grams, writes], expected[i], 'Cart at ' + ms + ' ms');
    });
});
