// What the RAMA tests share: the daemon, the database folder, opening it, putting it back to the snapshot,
// and the commands. Every call on a database is one command: the JSON body the Farseer backend sends, posted
// to a rama_daemon process on /database/runCommand.
//
// A write command runs in a transaction of its own. RAMA recalculates the cells the write reaches and commits
// to disk before the command answers, so a write is visible, and durable, as soon as it returns.
//
// The tests only use what session() returns, and session() only needs a function that runs one command body.
// Another way to reach RAMA needs another such function and nothing else.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { splitCsv, readCsv } from '../../data/lib/csv.mjs';

export { readCsv };

/** The rama_daemon executable: RAMA_DAEMON_BINARY, or the one the @farseer/rama package carries for this platform. */
const DAEMON = process.env.RAMA_DAEMON_BINARY || createRequire(import.meta.url)('@farseer/rama').daemonPath();
/** The tenant name the daemon serves its one database under. */
const TENANT = 'fpabench';

/** What goes in the results about the system: the daemon's own identity, from `rama_daemon --version --json`. close() sets durableCommits to what the daemon answers. */
const identity = JSON.parse(execFileSync(DAEMON, ['--version', '--json']).toString());
export const system = {
    name: 'RAMA',
    version: identity.build,
    settings: { binary: 'rama_daemon (release)', transport: 'HTTP /database/runCommand', durableCommits: null, abakus: true, threads: 'default' },
};

/** The database folder of a work folder, and the snapshot L1 leaves next to it. */
export const dbOf = (work) => path.join(work, 'rama-db');
export const snapshotOf = (work) => path.join(work, 'rama-db.snapshot');

/** A model import only adds and changes. It never deletes rows, tables, columns or variables. */
export const NO_DELETE = { rows: false, tables: false, columns: false, variables: false };

// A command id for each write command, and its checksum, as the backend gives them.
let commandId = 0;

/** A name in a RAMA formula, quoted. */
export const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** One dimension filter in a RAMA formula: one member, or any of several. */
const filter = (d, m) => (Array.isArray(m) ? (m.length === 1 ? `${q(d)}>${q(m[0])}` : `or(${m.map((x) => `${q(d)}>${q(x)}`).join(', ')})`) : `${q(d)}>${q(m)}`);

/** The RAMA formula for the sum of a variable over a slice, such as sum("Volume", "Country">"DE"). */
export const cell = (variable, where) => `sum(${[q(variable), ...Object.entries(where).map(([d, m]) => filter(d, m))].join(', ')})`;

/** A file path as a command body takes it: with forward slashes. */
const wirePath = (file) => file.replace(/\\/g, '/');

/** Opens a database folder. Returns what session() returns. The daemon starts at once; ready() waits until it serves, and so does the first command. */
export function open(work) {
    return session(...daemon(work, false));
}

/** Creates an empty database folder, with RAMA's builtin dimensions. */
export function create(work) {
    fs.rmSync(dbOf(work), { recursive: true, force: true });
    return session(...daemon(work, true));
}

/** One HTTP request with no timeouts: a load command answers only when it has finished, which can take hours. */
function request(method, url, body) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const headers = body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, agent: false, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.setTimeout(0);
        if (body !== undefined) req.write(body);
        req.end();
    });
}

/**
 * One rama_daemon process on the database folder, reached over HTTP: a function that runs one command body and
 * gives its answer, and one that stops the process. The process is started now and the first command waits until
 * it serves.
 */
function daemon(work, creating) {
    const args = [dbOf(work), '--manager', '127.0.0.1:0', '--tenant', TENANT, '--allow-local-file-paths', '--commit-flush', 'on', ...(creating ? ['--create'] : [])];
    const child = spawn(DAEMON, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let exited = false;
    // Made here, so that close() cannot miss an exit that happens while it waits for something else.
    const ended = new Promise((resolve) => child.once('exit', () => { exited = true; resolve(); }));
    // The daemon prints RAMA_LISTENING <host:port> once it listens.
    const listening = new Promise((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (d) => {
            buf += d;
            const m = /RAMA_LISTENING (\S+)/.exec(buf);
            if (m) resolve('http://' + m[1]);
        });
        child.on('exit', (code, sig) => reject(new Error('rama_daemon ended before it listened: ' + (code ?? sig))));
    });
    // The daemon prints that line once the database is open, so the first status request normally answers 200.
    // A request that fails or is refused is repeated.
    const base = listening.then(async (url) => {
        for (;;) {
            if (exited) throw new Error('rama_daemon ended while opening the database');
            const r = await request('GET', url + '/database/status?database=' + TENANT).catch(() => null);
            if (r?.ok) return url;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    });
    base.catch(() => {});
    const send = async (body) => {
        const res = await request('POST', (await base) + '/database/runCommand', JSON.stringify({ ...body, database: TENANT }));
        if (!res.ok) throw new Error(`${body.type} failed: ${res.status} ${res.text.slice(0, 400)}`);
        return res.text.length ? JSON.parse(res.text) : {};
    };
    /** Asks the daemon whether its commits wait for the disk, untimed, so the results say what it did. */
    const checkDurable = async () => {
        const answer = await request('GET', (await base) + '/daemon/settings');
        system.settings.durableCommits = answer.ok && JSON.parse(answer.text).commitFlush === true;
        if (!system.settings.durableCommits) throw new Error('rama_daemon does not flush its commits: ' + answer.status + ' ' + answer.text.slice(0, 200));
    };
    /** Stops the daemon and waits until it has ended. */
    const close = async () => {
        if (exited) return;
        // Started before the check, so a daemon that does not answer is stopped too.
        const hard = setTimeout(() => child.kill('SIGKILL'), 120000);
        const durable = await checkDurable().then(() => null, (e) => e);
        child.kill('SIGTERM');
        await ended;
        clearTimeout(hard);
        if (durable) throw durable;
    };
    return [send, close, () => base];
}

/** Copies a database folder in full, as the other entries do: a copy that shares its blocks makes the first write to each block slower. */
export function copyDb(from, to) {
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, { recursive: true });
}

/**
 * The calls the tests make, over `send`, which runs one command body and gives its answer.
 * Returns { read, write, modelImport, importCsv, updateCells, evaluate, rows, storedValues, variable, gids,
 * memberNames, ready, close }.
 */
function session(send, close, ready) {
    /** Runs a read command and gives its data. */
    const read = async (body) => (await send(body)).data;
    /** Runs a write command, with the next command id. It has committed to disk when it returns. */
    const write = (body) => {
        const id = ++commandId;
        return send({ ...body, commandId: id, commandChecksumHex: id.toString(16).padStart(64, '0') });
    };

    // The tables, the variables, and the member gids and names per dimension, read from RAMA once per open, when
    // first needed. A member added later, as in M2, is not in them, and no test reads one by name.
    let tables = null;
    let variables = null;
    const members = new Map();
    const allTables = async () => (tables ??= new Map((await read({ type: 'GET_DTABLES', gids: null, includeMembers: false, columnIds: null })).map((t) => [t.name, t])));
    const table = async (d) => {
        const t = (await allTables()).get(d);
        if (!t) throw new Error(`no dimension ${d}`);
        return t;
    };
    /** The member gids and names of a dimension, in RAMA's order, read now. */
    const readMembers = async (d) => {
        const t = await table(d);
        const column = (name) => t.columns.find((c) => c.name === name).id;
        const [got] = await read({ type: 'GET_DTABLES', gids: [t.gid], includeMembers: true, columnIds: [column('gid'), column('name')] });
        const at = (name) => got.data[got.columns.findIndex((c) => c.name === name)];
        return { gids: at('gid'), names: at('name') };
    };
    const dimension = async (d) => {
        if (!members.has(d)) {
            const { gids, names } = await readMembers(d);
            members.set(d, { byName: new Map(names.map((n, i) => [n, gids[i]])), byGid: new Map(gids.map((g, i) => [g, names[i]])) });
        }
        return members.get(d);
    };
    /** A variable: its gid, the names of its dimensions in the order RAMA keeps them, and whether it is a measure. */
    const variable = async (name) => {
        if (!variables) {
            const gidName = new Map([...(await allTables()).values()].map((t) => [t.gid, t.name]));
            variables = new Map((await read({ type: 'GET_VARIABLES', gids: null })).map((v) => [v.name, { gid: v.gid, dims: v.tableGids.map((g) => gidName.get(g)), measure: v.measure }]));
        }
        const v = variables.get(name);
        if (!v) throw new Error(`no variable ${name}`);
        return v;
    };

    return {
        read,
        write,
        variable,
        /** Member name -> gid, for one dimension. */
        gids: async (d) => (await dimension(d)).byName,
        /** The names of a dimension's members, read from RAMA now. */
        memberNames: async (d) => (await readMembers(d)).names,
        /**
         * Imports a model, or a change to one, from a JSON file, as when Farseer pushes a model. The command names
         * its file by path, so the JSON is a file before the command runs.
         */
        modelImport: (file) => write({ type: 'MODEL_IMPORT', localFilePath: wirePath(file), options: { dryRun: false, deleteEnabled: NO_DELETE } }),
        /** Imports cells from a file in RAMA's CSV: value, variable gid and member gids. The native cell import. */
        importCsv: (file, overwrite) => write({ type: 'IMPORT_CELLS', localFilePath: wirePath(file), overwrite }),
        /** Writes cells, as when a user types into a Farseer sheet. Each update is { type: 'VARIABLE', formula, value }. */
        updateCells: (cellUpdates) => write({ type: 'UPDATE_CELLS', filters: [], cellUpdates, locks: [] }),
        /** The values of formulas, in one EVALUATE command. `named` holds [name, filter] pairs the formulas may name. */
        evaluate: async (formulas, named = []) => (await read({ type: 'EVALUATE', filters: named, queries: formulas.map((formula) => ({ type: 'VARIABLE', formula })), locks: [] })).map((r) => r.value),
        /**
         * Rows { key, value } of a stored variable summed over `by`, where the filters hold. With `by`, one
         * GROUPED_READ command gives the groups of `by` members that have a value, each folded by the variable's
         * rollup in one scan. Without `by`, one EVALUATE command reads the one cell.
         */
        async rows(name, by = [], where = {}) {
            if (by.length) {
                const groupTableGids = [];
                const names = [];
                for (const d of by) {
                    groupTableGids.push((await table(d)).gid);
                    names.push((await dimension(d)).byGid);
                }
                const { memberGids, values } = await read({ type: 'GROUPED_READ', groupTableGids, formulas: [cell(name, where)], filters: [] });
                const out = [];
                memberGids.forEach((g, i) => {
                    const v = values[0][i];
                    if (v !== null && v !== undefined) out.push({ key: Object.fromEntries(by.map((d, j) => [d, names[j].get(g[j])])), value: v });
                });
                return out;
            }
            // The filters are one named filter, defined once for the command and named in the formula.
            const shared = Object.entries(where).map(([d, m]) => filter(d, m));
            const named = shared.length ? [['shared', `and(${shared.join(', ')})`]] : [];
            const formula = `sum(${[q(name), ...(shared.length ? ['shared'] : [])].join(', ')})`;
            const [value] = await this.evaluate([formula], named);
            return value !== null && value !== undefined ? [{ key: {}, value }] : [];
        },
        /**
         * The value of every stored cell of a variable, for the untimed checks. EXPORT_CELLS writes the cells to
         * a CSV file with the value first, which is read line by line. A measure has no stored cells.
         */
        async storedValues(name) {
            if ((await variable(name)).measure) return [];
            const { filePath } = await read({ type: 'EXPORT_CELLS', formula: q(name), filters: [], tableGids: [], offset: 0, limit: 0 });
            const values = [];
            await eachLine(filePath, (fields) => values.push(fields[0] === '' ? null : Number(fields[0])));
            fs.rmSync(filePath, { force: true });
            return values;
        },
        /** Resolves once the daemon has opened the database. */
        ready,
        close,
    };
}

/** Puts the database folder back to the snapshot, without opening it. */
export function reset(work) {
    copyDb(snapshotOf(work), dbOf(work));
}

/** Puts the database folder back to the snapshot and opens it. Resolves once the daemon serves it, so no test but R8 times the open. */
export async function restore(work) {
    reset(work);
    const db = open(work);
    // This fails only when the daemon has ended, so there is nothing to stop then.
    await db.ready();
    return db;
}

/**
 * Writes cells of read-only variables, such as IMPORT Unit Weight, through RAMA's native cell import, as a
 * data import in Farseer does. UPDATE_CELLS refuses them, as it refuses a user typing into a locked cell.
 * Each cell is { variable, at: { dim: member }, value }.
 */
export async function importCells(db, work, cells) {
    if (!cells.length) return;
    // Members go in the order RAMA keeps the variable's dimensions, which need not be the model's.
    const lines = [];
    for (const c of cells) {
        const { gid, dims } = await db.variable(c.variable);
        const key = [];
        for (const d of dims) {
            const g = (await db.gids(d)).get(c.at[d]);
            if (g === undefined) throw new Error(`no member ${c.at[d]} in ${d}`);
            key.push(g);
        }
        lines.push(`${c.value},${gid},${key.join(':')}`);
    }
    const file = path.join(work, 'import.csv');
    fs.writeFileSync(file, lines.join('\n') + '\n');
    await db.importCsv(file, true);
}

/** One of the JSON files in model/, made by model/lib/rama/generate.mjs from the model. It is the JSON a model import takes. */
export const modelFile = (name) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'model', name), 'utf8');

/** The file in a work folder that a model import reads. Writes `json` to it and returns its path. */
export function modelImportFile(work, json) {
    const file = path.join(work, 'model-import.json');
    fs.writeFileSync(file, json);
    return file;
}

/** Each line of a CSV file after the header, as fields. Calls fn(fields, header). The file is streamed. */
export async function eachLine(file, fn) {
    let header = null;
    for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
        if (!line) continue;
        const fields = splitCsv(line);
        if (!header) header = fields;
        else fn(fields, header);
    }
}
