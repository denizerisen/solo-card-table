// Plays every game file automatically.
//   node test.js            quick checks
//   node test.js solve klondike    can this game be won? (slower, one game at a time)
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { createGame, validate } = require('./engine.js');

const load = (id) => JSON.parse(fs.readFileSync(path.join(__dirname, 'games', id + '.json'), 'utf8'));
const ids = ['scoundrel', 'klondike', 'freecell', 'spider'];
const pick = (a, r) => a[Math.floor(r() * a.length)];
const random = (seed) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

// 1. Random legal play. No card may ever be lost or duplicated, and blocked moves must be refused.
function fuzz(id, games, maxTurns) {
  const g = createGame(load(id));
  let turns = 0, refused = 0;
  const ends = { win: 0, lose: 0, stuck: 0, 'turn limit': 0 };
  for (let seed = 1; seed <= games; seed++) {
    const r = random(seed);
    let s = g.start(seed);
    const deck = Object.values(s.piles).flat().map((c) => c.id).sort((a, b) => a - b).join();
    let end = 'turn limit';
    for (let t = 0; t < maxTurns; t++) {
      const all = g.options(s);
      const legal = all.filter((o) => o.reason === null);
      const bad = all.filter((o) => o.reason !== null);
      if (bad.length) {
        const before = JSON.stringify(s);
        assert.throws(() => g.play(s, pick(bad, r)), /Illegal/);
        assert.equal(JSON.stringify(s), before);
        refused++;
      }
      if (s.status !== 'playing') { end = s.status; break; }
      if (!legal.length) { end = 'stuck'; break; }
      s = g.apply(s, pick(legal, r));
      turns++;
      assert.equal(Object.values(s.piles).flat().map((c) => c.id).sort((a, b) => a - b).join(), deck, id + ' lost a card');
    }
    ends[end]++;
  }
  console.log(`${id.padEnd(10)} ${games} random games, ${turns} moves, ${refused} illegal moves tried and refused`, JSON.stringify(ends));
}

// 2. Scoundrel, checked against a second, separately written version of its rules.
function crossCheckScoundrel(games) {
  const g = createGame(load('scoundrel'));
  const val = (c) => (c.n === 1 ? 14 : c.n);
  for (let seed = 1; seed <= games; seed++) {
    const r = random(seed + 999);
    let s = g.start(seed);
    let hp = 20, weapon = 0, ceiling = 99, healed = false, faced = 0, ranLast = false, last = 0;
    while (s.status === 'playing') {
      const roomBefore = [0, 1, 2, 3].map((n) => s.piles['room:' + n][0]).filter(Boolean);
      const canAvoid = faced === 0 && !ranLast && roomBefore.length === 4;
      const legal = g.legal(s);
      assert.equal(legal.some((o) => o.move === 'avoid'), canAvoid);
      for (const c of roomBefore) {
        const armed = legal.some((o) => o.card === c.id && o.move === 'fight-with-weapon');
        const monster = c.s === 'clubs' || c.s === 'spades';
        assert.equal(armed, monster && weapon > 0 && val(c) < ceiling);
      }
      const o = pick(legal, r);
      const dungeonBefore = s.piles.dungeon.length;
      const c = o.from && s.piles[o.from][0];
      s = g.apply(s, o);
      if (o.move === 'avoid') { ranLast = true; }
      else {
        ranLast = false; faced++; last = 0;
        if (o.move === 'fight-with-weapon') { hp -= Math.max(0, val(c) - weapon); ceiling = val(c); }
        else if (c.s === 'clubs' || c.s === 'spades') hp -= val(c);
        else if (c.s === 'diamonds') { weapon = val(c); ceiling = 99; }
        else { last = val(c); if (!healed) hp = Math.min(20, hp + val(c)); healed = true; }
      }
      assert.equal(s.vars.health, hp);
      if (hp > 0 && (o.move === 'avoid' || s.piles.dungeon.length < dungeonBefore)) { faced = 0; healed = false; }
    }
    if (s.status === 'win') assert.equal(s.score, hp === 20 ? 20 + last : hp);
    else assert.equal(s.score, hp - s.piles.dungeon.filter((c) => c.s === 'clubs' || c.s === 'spades').reduce((n, c) => n + val(c), 0));
  }
  console.log(`scoundrel  ${games} games match a second version of the rules, including scores`);
}

// 3. Can it be won? A general solver, steered only by the file's own "progress" rule.
function solve(g, seed, width, depth) {
  const key = (s) => Object.entries(s.piles).map(([k, p]) => k.split(':')[0] + '=' + p.map((c) => c.n + c.s[0] + (c.up ? '' : '?')).join('')).sort().join('|') + JSON.stringify(s.vars);
  let beam = [g.start(seed)];
  const seen = new Set();
  for (let d = 0; d < depth && beam.length; d++) {
    const next = [];
    for (const s of beam) {
      for (const o of g.legal(s)) {
        const t = g.apply(s, o);
        if (t.status === 'win') return t;
        if (t.status !== 'playing') continue;
        const k = key(t);
        if (seen.has(k)) continue;
        seen.add(k);
        next.push([g.value(g.def.progress, t), t]);
      }
    }
    beam = next.sort((a, b) => b[0] - a[0]).slice(0, width).map((x) => x[1]);
  }
  return null;
}
function winnable(id, games, width, depth) {
  const g = createGame(load(id));
  let won = 0;
  const t = Date.now();
  for (let seed = 1; seed <= games; seed++) if (solve(g, seed, width, depth)) won++;
  console.log(`${id.padEnd(10)} solver won ${won} of ${games} deals (${((Date.now() - t) / 1000).toFixed(1)}s)`);
  return won;
}

// 4. Broken game files must be explained, not crash.
function brokenFiles() {
  const breakIt = (fn) => { const d = load('scoundrel'); fn(d); return validate(d); };
  const cases = [
    breakIt((d) => { d.moves[0].to = 'wepon'; }),
    breakIt((d) => { d.moves[0].when = 'card is dragon'; }),
    breakIt((d) => { d.win.when = 'health > '; }),
    breakIt((d) => { d.moves[3].then[1].set = 'mana'; }),
    breakIt((d) => { delete d.piles; }),
  ];
  cases.forEach((e) => { assert(e.length); console.log('  caught:', e[0]); });
}

// 5. Winning scores, from positions one card away from the end.
function scoundrelWins() {
  const g = createGame(load('scoundrel'));
  const finish = (health, card, vars, move) => {
    const s = g.start(1);
    for (const id in s.piles) s.piles[id] = [];
    s.piles['room:0'] = [{ id: 0, up: true, ...card }];
    s.piles.weapon = [{ id: 1, n: 5, s: 'diamonds', up: true }];
    Object.assign(s.vars, { health, faced: 1, ...vars });
    return g.apply(s, g.legal(s).find((o) => o.move === move));
  };
  const check = (s, status, score) => assert.deepEqual([s.status, s.score], [status, score]);
  check(finish(20, { n: 7, s: 'hearts' }, {}, 'drink'), 'win', 27);
  check(finish(10, { n: 5, s: 'hearts' }, {}, 'drink'), 'win', 15);
  check(finish(20, { n: 5, s: 'hearts' }, { healed: 1 }, 'drink'), 'win', 25);
  check(finish(14, { n: 8, s: 'clubs' }, {}, 'fight-with-weapon'), 'win', 11);
  check(finish(20, { n: 4, s: 'clubs' }, { lastPotion: 9 }, 'fight-with-weapon'), 'win', 20);
  check(finish(14, { n: 1, s: 'spades' }, {}, 'fight-barehanded'), 'lose', 0);
  console.log('scoundrel  winning and losing scores are right');
}

const SOLVE = { scoundrel: [50, 200, 80], klondike: [12, 150, 250], freecell: [4, 200, 200], spider: [3, 100, 300] };
for (const id of ids) assert.deepEqual(validate(load(id)), []);
if (process.argv[2] === 'solve') {
  const id = process.argv[3];
  assert(winnable(id, ...SOLVE[id]));
} else {
  fuzz('scoundrel', 2000, 500);
  fuzz('klondike', 60, 200);
  fuzz('freecell', 60, 200);
  fuzz('spider', 40, 200);
  crossCheckScoundrel(5000);
  scoundrelWins();
  brokenFiles();
}
console.log('All checks passed');
