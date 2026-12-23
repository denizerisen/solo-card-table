// Card game engine. It knows cards, piles, counters and moves, but no specific game.
// Every game is a JSON file in games/. Rules in those files are short expressions such as
//   "card is monster and card.value < weapon.top.value"
// which are parsed here (never eval'd), so a game file can only do what this engine allows.
(function (root) {
  'use strict';

  const SUITS = ['clubs', 'diamonds', 'hearts', 'spades'];
  const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

  // ---------- Expression language ----------

  const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|'([^']*)'|([A-Za-z_]\w*)|(==|!=|<=|>=|[<>+\-*\/().,?:]))/y;

  function tokenize(src) {
    const out = [];
    TOKEN.lastIndex = 0;
    while (TOKEN.lastIndex < src.length) {
      if (!src.slice(TOKEN.lastIndex).trim()) break;
      const at = TOKEN.lastIndex;
      const m = TOKEN.exec(src);
      if (!m) throw new Error(`Cannot read "${src.slice(at)}" in rule "${src}"`);
      if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
      else if (m[2] !== undefined) out.push({ t: 'str', v: m[2] });
      else if (m[3] !== undefined) out.push({ t: 'id', v: m[3] });
      else out.push({ t: 'op', v: m[4] });
    }
    return out;
  }

  const none = (a, b) => a === null || a === undefined || b === null || b === undefined;
  const BINARY = {
    '==': (a, b) => a === b,
    '!=': (a, b) => a !== b,
    '<': (a, b) => !none(a, b) && a < b,
    '<=': (a, b) => !none(a, b) && a <= b,
    '>': (a, b) => !none(a, b) && a > b,
    '>=': (a, b) => !none(a, b) && a >= b,
    '+': (a, b) => (none(a, b) ? null : a + b),
    '-': (a, b) => (none(a, b) ? null : a - b),
    '*': (a, b) => (none(a, b) ? null : a * b),
    '/': (a, b) => (none(a, b) ? null : a / b),
  };

  const cache = new Map();

  // Turns a rule into { run(scope), names, calls }.
  function compile(src) {
    src = String(src);
    if (cache.has(src)) return cache.get(src);
    const toks = tokenize(src);
    const names = new Set();
    const calls = new Set();
    const props = new Set();
    let i = 0;
    const peek = (v) => toks[i] && toks[i].v === v && toks[i].t !== 'str';
    const take = (v) => (peek(v) ? (i++, true) : false);
    const need = (v) => {
      if (!take(v)) throw new Error(`Expected "${v}" in rule "${src}"`);
    };

    function ternary() {
      const c = or();
      if (!take('?')) return c;
      const a = ternary();
      need(':');
      const b = ternary();
      return (s) => (c(s) ? a(s) : b(s));
    }
    function or() {
      let l = and();
      while (take('or')) { const a = l, b = and(); l = (s) => !!a(s) || !!b(s); }
      return l;
    }
    function and() {
      let l = not();
      while (take('and')) { const a = l, b = not(); l = (s) => !!a(s) && !!b(s); }
      return l;
    }
    function not() {
      if (take('not')) { const a = not(); return (s) => !a(s); }
      return compare();
    }
    function compare() {
      const l = binary(['+', '-'], () => binary(['*', '/'], unary));
      if (take('is')) {
        const k = toks[i++];
        if (!k || k.t !== 'id') throw new Error(`Expected a kind of card after "is" in rule "${src}"`);
        names.add(k.v);
        return (s) => s.is(l(s), k.v);
      }
      for (const op of ['==', '!=', '<=', '>=', '<', '>']) {
        if (take(op)) {
          const r = binary(['+', '-'], () => binary(['*', '/'], unary));
          return (s) => BINARY[op](l(s), r(s));
        }
      }
      return l;
    }
    function binary(ops, next) {
      let l = next();
      for (;;) {
        const op = ops.find((o) => peek(o));
        if (!op) return l;
        i++;
        const a = l, b = next();
        l = (s) => BINARY[op](a(s), b(s));
      }
    }
    function unary() {
      if (take('-')) { const a = unary(); return (s) => -a(s); }
      return postfix();
    }
    function postfix() {
      const tok = toks[i++];
      if (!tok) throw new Error(`Rule "${src}" ends too early`);
      let node;
      if (tok.t === 'num' || tok.t === 'str') node = () => tok.v;
      else if (tok.t === 'op' && tok.v === '(') { node = ternary(); need(')'); }
      else if (tok.t === 'id' && (tok.v === 'true' || tok.v === 'false')) node = () => tok.v === 'true';
      else if (tok.t === 'id' && take('(')) {
        const args = [];
        if (!peek(')')) do args.push(ternary()); while (take(','));
        need(')');
        calls.add(tok.v);
        node = (s) => s.call(tok.v, args.map((a) => a(s)));
      } else if (tok.t === 'id') { names.add(tok.v); node = (s) => s.get(tok.v); }
      else throw new Error(`Unexpected "${tok.v}" in rule "${src}"`);
      while (take('.')) {
        const p = toks[i++];
        if (!p || p.t !== 'id') throw new Error(`Expected a property name in rule "${src}"`);
        props.add(p.v);
        const o = node;
        node = (s) => s.prop(o(s), p.v);
      }
      return node;
    }

    const run = ternary();
    if (i < toks.length) throw new Error(`Unexpected "${toks[i].v}" in rule "${src}"`);
    const out = { run, names, calls, props };
    cache.set(src, out);
    return out;
  }

  // ---------- Game ----------

  const FUNCTIONS = ['count', 'sum', 'empties', 'run', 'min', 'max', 'pow'];
  const CARD_PROPS = ['rank', 'number', 'value', 'suit', 'color', 'up'];
  const PILE_PROPS = ['count', 'empty', 'top', 'bottom'];
  const BOUND = ['card', 'next', 'from', 'to', 'pile', 'cards'];

  const list = (x) => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function createGame(def) {
    const errors = validate(def);
    if (errors.length) throw new Error(errors.join('\n'));

    // A pile with "count": 7 becomes seven piles: tableau:0 ... tableau:6
    const groups = {};
    const pileDef = {};
    for (const p of def.piles) {
      groups[p.id] = p.count ? Array.from({ length: p.count }, (_, n) => `${p.id}:${n}`) : [p.id];
      for (const id of groups[p.id]) pileDef[id] = p;
    }
    const kinds = def.kinds || {};
    const sequences = def.sequences || {};
    const counters = def.counters || {};
    const cardValue = (c) => (def.values && def.values[RANKS[c.n - 1]]) || c.n;

    // Everything a rule can see.
    function scope(state, bound) {
      const s = {
        get(name) {
          if (name in bound) return bound[name];
          if (name in state.vars) return state.vars[name];
          if (name in groups) return { ids: groups[name] };
          if (name in kinds) return { kind: name };
          if (name in sequences) return { seq: name };
          throw new Error(`Unknown name "${name}"`);
        },
        prop(o, p) {
          if (o === null || o === undefined) return null;
          if (o.ids) {
            const cards = o.ids.length === 1 ? state.piles[o.ids[0]] : o.ids.flatMap((id) => state.piles[id]);
            if (p === 'count') return cards.length;
            if (p === 'empty') return cards.length === 0;
            if (p === 'top') return cards[cards.length - 1] || null;
            if (p === 'bottom') return cards[0] || null;
          } else if (o.s) {
            if (p === 'rank') return RANKS[o.n - 1];
            if (p === 'number') return o.n;
            if (p === 'value') return cardValue(o);
            if (p === 'suit') return o.s;
            if (p === 'color') return o.s === 'hearts' || o.s === 'diamonds' ? 'red' : 'black';
            if (p === 'up') return o.up;
          }
          throw new Error(`Unknown property "${p}"`);
        },
        is(card, kind) {
          return !!card && !!compile(kinds[kind]).run(scope(state, { card }));
        },
        call(fn, args) {
          const cardsOf = (o, k) => {
            const all = o.ids.flatMap((id) => state.piles[id]);
            return k ? all.filter((c) => s.is(c, k.kind)) : all;
          };
          if (fn === 'count') return cardsOf(args[0], args[1]).length;
          if (fn === 'sum') return cardsOf(args[0], args[1]).reduce((n, c) => n + cardValue(c), 0);
          if (fn === 'empties') return args[0].ids.filter((id) => !state.piles[id].length).length;
          if (fn === 'run') return runLength(state, state.piles[args[0].ids[0]], args[1].seq);
          if (fn === 'min') return Math.min(...args);
          if (fn === 'max') return Math.max(...args);
          if (fn === 'pow') return Math.pow(args[0], args[1]);
          throw new Error(`Unknown function "${fn}"`);
        },
      };
      return s;
    }
    const evaluate = (src, state, bound) => compile(src).run(scope(state, bound || {}));
    // "Lose {card.value} health" -> "Lose 7 health"
    const fillText = (text, state, bound) =>
      text.replace(/\{([^}]+)\}/g, (_, e) => evaluate(e, state, bound));

    // How many cards at the end of a pile are face up and in sequence.
    function runLength(state, cards, seq) {
      if (!cards.length || !cards[cards.length - 1].up) return 0;
      let n = 1;
      const rule = compile(sequences[seq]);
      for (let k = cards.length - 2; k >= 0 && cards[k].up; k--, n++) {
        if (!rule.run(scope(state, { card: cards[k], next: cards[k + 1] }))) break;
      }
      return n;
    }

    // ---------- Effects: what a rule can do to the table ----------

    const turn = (c, face) => (face === undefined || c.up === (face === 'up') ? c : { ...c, up: face === 'up' });

    function pilesFor(name, bound) {
      return bound[name] && bound[name].ids ? bound[name].ids : groups[name];
    }

    function perform(state, effects, bound, random) {
      for (const e of list(effects)) {
        if (e.when !== undefined) {
          perform(state, evaluate(e.when, state, bound) ? e.then : e.else, bound, random);
        } else if (e.set !== undefined) {
          const c = counters[e.set];
          let v = evaluate(e.to, state, bound);
          if (c.max !== undefined) v = Math.min(c.max, v);
          if (c.min !== undefined) v = Math.max(c.min, v);
          state.vars[e.set] = v;
        } else if (e.flip !== undefined) {
          for (const id of pilesFor(e.flip, bound)) {
            const p = state.piles[id];
            if (p.length) p[p.length - 1] = { ...p[p.length - 1], up: !p[p.length - 1].up };
          }
        } else if (e.shuffle !== undefined) {
          for (const id of pilesFor(e.shuffle, bound)) shuffle(state.piles[id], random);
        } else if (e.deal !== undefined) {
          const src = state.piles[pilesFor(e.deal, bound)[0]];
          pilesFor(e.to, bound).forEach((id, n) => {
            const target = state.piles[id];
            if (e.only === 'empty' && target.length) return;
            const each = Array.isArray(e.each) ? e.each[n] : e.each || 1;
            for (let k = 0; k < each && src.length; k++) {
              const face = e.face === 'last' ? (k === each - 1 ? 'up' : 'down') : e.face || 'up';
              target.push(turn(src.pop(), face));
            }
          });
        } else if (e.move !== undefined) {
          const target = state.piles[pilesFor(e.to, bound)[0]];
          for (const id of pilesFor(e.move, bound)) {
            const src = state.piles[id];
            const n = e.count === undefined || e.count === 'all' ? src.length : Math.min(src.length, evaluate(e.count, state, bound));
            let cards = src.splice(src.length - n, n).map((c) => turn(c, e.face));
            if (e.reverse) cards.reverse();
            if (e.place === 'bottom') target.unshift(...cards);
            else target.push(...cards);
          }
        }
      }
    }

    function shuffle(cards, random) {
      for (let k = cards.length - 1; k > 0; k--) {
        const j = Math.floor(random() * (k + 1));
        [cards[k], cards[j]] = [cards[j], cards[k]];
      }
    }

    function checkEnd(state) {
      if (state.status !== 'playing') return;
      for (const end of ['win', 'lose']) {
        if (def[end] && evaluate(def[end].when, state)) {
          state.status = end;
          state.score = def[end].score === undefined ? null : evaluate(def[end].score, state);
          return;
        }
      }
    }

    // Rules that happen by themselves: turning a card over, dealing the next room.
    function settle(state) {
      checkEnd(state);
      for (let guard = 0; state.status === 'playing'; guard++) {
        if (guard > 200) throw new Error('The automatic rules never stop');
        let changed = false;
        for (const a of list(def.auto)) {
          for (const pile of a.each ? groups[a.each] : [null]) {
            const bound = pile ? { pile: { ids: [pile] } } : {};
            if (evaluate(a.when, state, bound)) { perform(state, a.then, bound); changed = true; }
          }
        }
        if (!changed) break;
        checkEnd(state);
      }
    }

    // ---------- Moves ----------

    const copy = (state) => ({
      ...state,
      vars: { ...state.vars },
      piles: Object.fromEntries(Object.entries(state.piles).map(([k, v]) => [k, v.slice()])),
    });

    function start(seed) {
      const random = rng(seed);
      const deck = [];
      const spec = def.deck || {};
      for (let copyNo = 0; copyNo < (spec.copies || 1); copyNo++) {
        for (const s of spec.suits || SUITS) {
          for (let n = 1; n <= 13; n++) deck.push({ id: deck.length, n, s, up: false });
        }
      }
      const state = {
        seed, status: 'playing', score: null, turns: 0,
        vars: Object.fromEntries(Object.entries(counters).map(([k, c]) => [k, c.start || 0])),
        piles: Object.fromEntries(Object.keys(pileDef).map((id) => [id, []])),
      };
      const kept = spec.remove ? deck.filter((card) => !evaluate(spec.remove, state, { card })) : deck;
      shuffle(kept, random);
      state.piles[groups[def.start][0]] = kept;
      perform(state, def.setup, {}, random);
      settle(state);
      return state;
    }

    // First unmet condition of a move, as text for the player. null means the move is legal.
    function blocked(m, state, bound) {
      for (const [rule, reason] of m.needs || []) {
        if (!evaluate(rule, state, bound)) return fillText(reason, state, bound);
      }
      return null;
    }

    // Every move that applies now. Legal ones have reason === null; the others say why not.
    function options(state) {
      if (state.status !== 'playing') return [];
      const out = [];
      for (const m of def.moves) {
        if (!m.from) {
          if (m.when !== undefined && !evaluate(m.when, state)) continue;
          out.push({ move: m.id, tap: m.tap, label: m.button, reason: blocked(m, state, {}), note: m.note ? fillText(m.note, state, {}) : '' });
          continue;
        }
        for (const src of list(m.from).flatMap((g) => groups[g])) {
          const cards = state.piles[src];
          if (!cards.length || !cards[cards.length - 1].up) continue;
          const most = !m.take || m.take === 'top' ? 1 : runLength(state, cards, m.take);
          for (let n = 1; n <= most; n++) {
            const card = cards[cards.length - n];
            for (const dst of groups[m.to]) {
              if (dst === src) continue;
              const bound = { card, cards: n, from: { ids: [src] }, to: { ids: [dst] } };
              if (m.when !== undefined && !evaluate(m.when, state, bound)) continue;
              out.push({
                move: m.id, from: src, to: dst, n, card: card.id, label: m.label,
                reason: blocked(m, state, bound), note: m.note ? fillText(m.note, state, bound) : '',
              });
            }
          }
        }
      }
      return out;
    }
    const legal = (state) => options(state).filter((o) => o.reason === null);

    // The only way to change the table. Anything that is not a legal option is refused.
    function play(state, action) {
      const ok = legal(state).find((o) => o.move === action.move && o.from === action.from && o.to === action.to && o.n === action.n);
      if (!ok) throw new Error('Illegal move');
      return apply(state, ok);
    }
    function apply(state, o) {
      const next = copy(state);
      const m = def.moves.find((x) => x.id === o.move);
      if (o.from) {
        const src = next.piles[o.from];
        const moved = src.splice(src.length - o.n, o.n);
        const bound = { card: moved[0], cards: o.n, from: { ids: [o.from] }, to: { ids: [o.to] } };
        perform(next, m.before, bound);
        next.piles[o.to].push(...moved);
        perform(next, m.then, bound);
      } else perform(next, m.then, {});
      next.turns++;
      settle(next);
      return next;
    }

    return { def, groups, pileDef, start, options, legal, play, apply, value: (src, state) => evaluate(src, state) };
  }

  // ---------- Checking a game file before anyone plays it ----------
  // Returns readable problems, so an AI (or a person) can fix the file.
  function validate(def) {
    const errors = [];
    const say = (where, msg) => errors.push(`${where}: ${msg}`);
    if (!def || typeof def !== 'object') return ['The game file is not an object'];
    for (const k of ['id', 'name', 'piles', 'table', 'start', 'moves', 'win']) if (def[k] === undefined) say(k, 'is missing');
    if (errors.length) return errors;

    const pileIds = def.piles.map((p) => p.id);
    const named = [...pileIds, ...Object.keys(def.counters || {}), ...Object.keys(def.kinds || {}), ...Object.keys(def.sequences || {})];
    named.forEach((n, k) => {
      if (named.indexOf(n) !== k) say(n, 'is used for two different things');
      if (BOUND.includes(n) || FUNCTIONS.includes(n)) say(n, 'is a reserved word');
    });

    const rule = (where, src, bound = []) => {
      let c;
      try { c = compile(src); } catch (e) { return say(where, e.message); }
      for (const n of c.names) if (!named.includes(n) && !bound.includes(n)) say(where, `uses "${n}", which does not exist here`);
      for (const f of c.calls) if (!FUNCTIONS.includes(f)) say(where, `uses unknown function "${f}"`);
      for (const p of c.props) if (!CARD_PROPS.includes(p) && !PILE_PROPS.includes(p)) say(where, `uses unknown property "${p}"`);
    };
    const text = (where, t, bound) => { for (const m of t.matchAll(/\{([^}]+)\}/g)) rule(where, m[1], bound); };
    const pile = (where, id, bound = []) => { if (!pileIds.includes(id) && !bound.includes(id)) say(where, `there is no pile "${id}"`); };
    const effects = (where, es, bound = []) => {
      for (const e of list(es)) {
        if (e.when !== undefined) { rule(where, e.when, bound); effects(where, e.then, bound); effects(where, e.else, bound); }
        else if (e.set !== undefined) {
          if (!(def.counters || {})[e.set]) say(where, `there is no counter "${e.set}"`);
          rule(where, e.to, bound);
        } else if (e.move !== undefined || e.deal !== undefined) {
          pile(where, e.move === undefined ? e.deal : e.move, bound);
          pile(where, e.to, bound);
          if (e.move !== undefined && e.count !== undefined && e.count !== 'all') rule(where, e.count, bound);
        } else if (e.flip !== undefined || e.shuffle !== undefined) pile(where, e.flip === undefined ? e.shuffle : e.flip, bound);
        else say(where, `unknown effect ${JSON.stringify(e)}`);
      }
    };

    pile('start', def.start);
    if (def.deck && def.deck.remove) rule('deck.remove', def.deck.remove, ['card']);
    for (const [k, v] of Object.entries(def.kinds || {})) rule(`kinds.${k}`, v, ['card']);
    for (const [k, v] of Object.entries(def.sequences || {})) rule(`sequences.${k}`, v, ['card', 'next']);
    const shown = def.table.flat().filter(Boolean);
    shown.forEach((id) => pile('table', id));
    def.piles.forEach(({ id, hidden }) => { if (!hidden && !shown.includes(id)) say('table', `pile "${id}" is never shown`); });
    effects('setup', def.setup);
    const seen = new Set();
    for (const m of def.moves) {
      const w = `move "${m.id}"`;
      if (seen.has(m.id)) say(w, 'is listed twice');
      seen.add(m.id);
      const bound = m.from ? ['card', 'cards', 'from', 'to'] : [];
      if (m.from) { list(m.from).forEach((f) => pile(w, f)); pile(w, m.to); }
      else if (!m.button && !m.tap) say(w, 'needs "from" and "to", a "button", or a pile to "tap"');
      if (m.tap) pile(w, m.tap);
      if (m.take && m.take !== 'top' && !(def.sequences || {})[m.take]) say(w, `there is no sequence "${m.take}"`);
      if (m.when !== undefined) rule(w, m.when, bound);
      for (const n of m.needs || []) { rule(w, n[0], bound); text(w, n[1], bound); }
      if (m.note) text(w, m.note, bound);
      effects(w, m.before, bound);
      effects(w, m.then, bound);
    }
    for (const a of list(def.auto)) {
      const bound = a.each ? ['pile'] : [];
      if (a.each) pile('auto', a.each);
      rule('auto', a.when, bound);
      effects('auto', a.then, bound);
    }
    for (const end of ['win', 'lose']) {
      if (!def[end]) continue;
      rule(end, def[end].when);
      if (def[end].score !== undefined) rule(`${end}.score`, def[end].score);
    }
    if (def.progress) rule('progress', def.progress);
    return errors;
  }

  root.CardEngine = { createGame, validate, RANKS, SUITS };
  if (typeof module !== 'undefined') module.exports = root.CardEngine;
})(typeof window !== 'undefined' ? window : globalThis);
