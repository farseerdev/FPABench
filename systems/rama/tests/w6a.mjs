// W6a Change the cost of a warehouse, on RAMA.
//
// A planner raises one cost center's operating cost for one account and plan month. A warehouse's cost is allocated to customers, so the write moves thousands of allocated cells.
// UPDATE_CELLS writes it, and the commit recalculates every cell it reaches. Timed until the country's EBIT
// for the month can be read.

import { restore, cell } from '../db.mjs';

export default {
    async setup(context) {
        context.db = await restore(context.work);
    },

    async run({ db, pick: { at, country, value } }) {
        await db.updateCells([{ type: 'VARIABLE', formula: cell('OPEX IN', at), value }]);

        return await db.rows('EBIT OUT', [], { Country: country, Versions: at.Versions, Years: at.Years, Months: at.Months });
    },

    teardown: ({ db }) => db.close(),
};
