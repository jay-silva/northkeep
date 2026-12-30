// One process of the concurrency test: takes the real write lock and flips its own member's presence in the team.
import { nodePlatform } from '@northkeep/platform-node';
import { setPlatform } from '@northkeep/core';
import fs from 'node:fs';
const { TeamFile } = await import('../dist/team-store.js');
setPlatform(nodePlatform());
const [file, keyHex, stampFile, job, n] = process.argv.slice(2);
const read = () => JSON.parse(fs.readFileSync(stampFile, 'utf8'));
const write = (value) => { fs.writeFileSync(`${stampFile}.${process.pid}`, JSON.stringify(value)); fs.renameSync(`${stampFile}.${process.pid}`, stampFile); };
const stamps = { available: true, get: (p) => read()[p] ?? [], set: (p, s) => write({ ...read(), [p]: s }), delete: (p) => { const all = read(); delete all[p]; write(all); } };
const team = TeamFile.open(file, Buffer.from(keyHex, 'hex'), stamps, { proven: false });
const P = 'bird-garden';
team.forProject(P, ['doc']);
let wins = 0;
for (let i = 0; i < 10; i += 1) {
  if (job === 'join') {
    const chat = { app: 'codex', chat_id: `thread-${n}-number-${i}` };
    team.join(P, chat, `Bot ${n} ${i}`, Date.now());
    const mine = team.requests(P, Date.now()).find((r) => r.chat_id === chat.chat_id);
    team.letIn(P, [mine.id], undefined, Date.now());
  } else if (job === 'claim') {
    for (const d of team.due(Date.now(), new Set(['codex']))) if (team.claimWake(d, Date.now())) wins += 1;
  } else team.setPaused(P, i % 2 === 0, Date.now());
}
team.close();
console.log(wins);
