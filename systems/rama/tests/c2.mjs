// C2 All checks, on RAMA. Untimed.
//
// Every CHECK variable of the model is 0 in every cell of the snapshot. Returns each stored cell that is not
// 0, so errors of opposite sign cannot cancel out in a total.

import { restore, modelFile } from '../db.mjs';

// The CHECK variables of the model, read once when the file loads.
const CHECKS = JSON.parse(modelFile('model.json')).variables.filter((v) => v.name.startsWith('CHECK ') && v.formula);

export default {
    async setup(context) {
        context.db = await restore(context.work);
    },

    async run({ db }) {
        const out = [];
        for (const v of CHECKS) {
            let k = 0;
            for (const value of await db.storedValues(v.name)) {
                if (value) out.push({ key: { check: v.name, row: String(k++) }, value });
            }
        }
        return out;
    },

    teardown: ({ db }) => db.close(),
};
