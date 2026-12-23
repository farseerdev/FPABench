// R2b P&L by channel, on RAMA.
//
// The P&L in euros by line and channel, for the plan year.
// Setup puts the database back to the snapshot and opens it. Each run reads.

import { restore } from '../db.mjs';

export default {
    async setup(context) {
        context.db = await restore(context.work);
    },

    run: ({ db }) => db.rows('PL EUR OUT', ['PL Line', 'Channel'], { Versions: 'FC 6+6', Years: 'Y2026' }),

    teardown: ({ db }) => db.close(),
};
