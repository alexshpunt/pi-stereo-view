// JS owns transcript state and cached per-row UI. The host passes native objects only.
const ink = 0x2b2a27, muted = 0x7d786f, accent = 0x3b6fd8, line = 0xe4e0d8, white = 0xffffff;
const row = (style, ...children) => ({type:'row', ...style, children});
const col = (style, ...children) => ({type:'col', ...style, children});
const label = (value, style = {}) => ({type:'text', value, color:ink, ...style});
const prose = (parts, style = {}) => label('', {parts, wrap:true, w_full:true, ...style});
const wide = {w_full:true}, flex = {grow:1, min_w:0};
const rule = {h:1, ...wide, fill:line};
const heading = title => row({px:16, pt:16, pb:8}, label(title, {size:11, weight:600, color:muted}));

const S = {
  entries: [], messages: [], rows: [],
  rowCache: new Map(),
  orderVersion: 0,
  playing: false, speed: 80, tokens: 0, max: 0, frames: [],
  cpu: null, ram: null, open: null, reload: null, error: false,
  jsBuilds: 0, jsCacheHits: 0,
};

function rawBlock(b) {
  if (b.messageIndex != null) return b;
  const r = {k:b.k, text:b.text == null ? '' : b.text, md:null};
  if (b.name != null) r.name = b.name;
  if (b.err != null) r.err = !!b.err;
  if (b.mime != null) r.mime = b.mime;
  r.lines = 1 + newlineCount(r.text);
  return r;
}

function newlineCount(text) {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

// Hints only: do not parse offscreen Markdown or assume the measured width.
// Count explicit lines for preformatted text; prose may collapse soft breaks.
function estimateRow(row) {
  let height = 0;
  for (const item of row.items) {
    if (item.kind === 'tool') {
      height += 14;
      for (const b of [item.output, item.diff]) {
        if (b) height += 20 + 12.5 * b.lines;
      }
    } else if (item.kind === 'reasoning') {
      height += 14 * item.block.lines;
    } else {
      height += 14;
    }
  }
  return Math.ceil(height);
}

// Replay appends to the last message. A following output/diff may still
// belong to a tool in the preceding message, even across message boundaries.
function addMessage(m) {
  const message = {id:m.id, role:m.role, blocks:[]};
  S.messages.push(message);
  for (const block of m.blocks || []) {
    const owner = appendBlock(message, block);
    // Merged tool output can come from a different source message.
    if (block.messageIndex != null) (S.rows[owner].pending ??= []).push(block);
  }
}

function appendBlock(message, block) {
  const b = rawBlock(block);
  message.blocks.push(b);
  const last = S.rows[S.rows.length - 1];
  const tail = last && last.items[last.items.length - 1];
  if (tail && tail.kind === 'tool' && !tail.diff) {
    if (b.k === 'tool_output' && tail.call && !tail.output && tail.call.name === b.name) {
      tail.output = b;
      return b.owner = S.rows.length - 1;
    }
    if (b.k === 'diff') {
      tail.diff = b;
      return b.owner = S.rows.length - 1;
    }
  }
  if (!last || last.message !== message) {
    S.rows.push({key:`${S.messages.length}:${message.id}`, message, version:0, items:[]});
    S.orderVersion++;
  }
  const role = message.role;
  const item = b.k === 'markdown' || b.k === 'image' || b.k === 'reasoning'
    ? {kind:b.k, block:b, role}
    : {kind:'tool', role, call:b.k === 'tool_call' ? b : null,
       output:b.k === 'tool_output' ? b : null, diff:b.k === 'diff' ? b : null};
  b.owner = S.rows.length - 1;
  S.rows[b.owner].items.push(item);
  return b.owner;
}

function controls(s) {
  const button = (action, title, active = false) => row({action, px:9, h:31, center_y:true, radius:6,
    fill:active ? accent : white, border:active ? accent : line, hover:active ? 0x315fc0 : 0xe9e6df},
    label(title, {color:active ? white : ink}));
  const f = s.speedFraction;
  const slider = row({...flex, key:'speed', drag:'speed', h:20, center_y:true},
    {grow:f, w:0, h:5, radius:3, fill:accent}, {w:14, h:14, radius:7, fill:accent},
    {grow:1-f, w:0, h:5, radius:3, fill:0xd0cec8});
  return col({...wide, px:16, pt:12, pb:20, gap:8},
    row({gap:6}, button('toggle', s.playing ? 'Pause' : 'Play', s.playing),
      button('restart', 'Restart'), button('history', 'Full history')),
    row({...wide, gap:8, center_y:true}, label('Speed', {color:muted}), slider, label(`${s.speed} tok/s`, {w:76})));
}

function statsPanel(s) {
  const sorted = [...s.frames].sort((a,b) => a-b), n = sorted.length;
  const fps = n * 1000 / sorted.reduce((a,b) => a+b, 0);
  const ms = x => x == null ? null : `${Math.round(x)} ms`;
  const bars = Array.from({length:60}, (_,i) => ({grow:1, fill:0x9fb6e6,
    h:Math.min(32, Math.max(1, (s.frames[n-60+i] || 0) * 1.6))}));
  const values = [
    ['FPS', n ? fps.toFixed(0) : null],
    ['Frame p50 / p95', n ? `${sorted[n>>1].toFixed(1)} / ${sorted[Math.floor(n*.95)].toFixed(1)} ms` : null],
    ['CPU', s.cpu == null ? null : `${Math.round(s.cpu)} %`], ['RAM', s.ram],
    ['Session open', ms(s.open)], ['JS reload', ms(s.reload)], ['Streamed', `${s.tokens} / ${s.max} tok`]
  ];
  return col({...wide, px:16, pt:8, pb:16, gap:4}, row({...wide, h:32, gap:1, items_end:true}, ...bars),
    ...values.map(([k,v]) => row({...wide, h:17, justify_between:true},
      label(k, {size:13, color:muted}), label(v ?? '—', {size:13}))));
}

function sidebarView(s) {
  const entries = s.entries.map(([title,size,selected],i) => row({...wide, key:`session-${i}`, action:String(i),
    radius:6, items_stretch:true, ...(selected ? {fill:white} : {hover:0xe9e6df})},
    {w:selected ? 3 : 0, fill:accent}, col({...flex, pl:selected ? 7 : 10, pr:10, py:8, gap:2},
      label(title, {...wide, weight:500, truncate:true}), label(size, {size:12, color:muted}))));
  return col({w_frac:.2, min_w:260, h_full:true, fill:0xf3f1ec},
    col({...wide, pt:16, px:16}, row({...wide, h:42, px:12, center_y:true, radius:8, fill:white, border:line},
      label('QuickJS + Rune', {size:15, weight:700}))), heading('SESSIONS'),
    col({...wide, key:'sessions', h:0, grow:1, min_h:0, scroll:false}, col({...wide, px:8, gap:2}, ...entries)),
    rule, controls(s), heading('STATS'), statsPanel(s));
}

function code(body, diff) {
  const parts = diff ? body.split(/(?<=\n)/).map(text => ({text,
    color:text.startsWith('+') ? 0x2f7d32 : text.startsWith('-') ? 0xb3261e : ink})) : [{text:body}];
  return col({...wide, px:12, py:10, radius:8, fill:0xf6f4ef}, prose(parts, {mono:true, size:12.5}));
}

function markdown(b) {
  const inline = spans => spans.map(p => ({text:p.text, bold:p.bold, italic:p.italic, mono:p.code,
    color:p.href || p.code ? accent : p.strike ? muted : undefined, underline:!!p.href, bg:p.code ? 0xf6f4ef : undefined}));
  if (b.Paragraph) return prose(inline(b.Paragraph));
  if (b.Heading) return prose(inline(b.Heading.spans), {weight:600, size:[14,21,17,15][b.Heading.level] || 14});
  if (b.CodeBlock) return code(b.CodeBlock.code, b.CodeBlock.is_diff);
  if (b.List) return col({...wide, gap:4, pl:8}, ...b.List.items.map((item,i) => row({...wide, gap:8},
    label(b.List.ordered ? `${b.List.start+i}.` : '•', {color:muted}), prose(inline(item), flex))));
  if (b.Quote) return row({...wide, gap:8, items_stretch:true}, {w:3, fill:accent}, prose(inline(b.Quote), {...flex, color:muted}));
  return rule;
}

function tool(call, output, diff) {
  let arg = '';
  if (call) {
    try {
      const a = JSON.parse(call.text);
      arg = [a.command,a.path,a.query,a.url,a.pattern].find(x => typeof x === 'string') ?? '';
    } catch { arg = '▌'; }
  }
  const body = [];
  if (output) body.push(rule, code(output.text, false));
  if (diff) body.push(rule, code(diff, true));
  return col({...wide, radius:8, border:line, fill:white}, row({...wide, px:12, py:7, gap:8},
    label(call?.name || output?.name || 'Diff', {size:13, weight:600}),
    prose([{text:arg}], {...flex, mono:true, size:13, color:muted})), ...body);
}

function parseMd(block) {
  if (!block.md) block.md = __parseMarkdown(block.text);
  return block.md;
}

function buildRow(entry) {
  const items = [];
  for (const it of entry.items) {
    let item, md = false;
    if (it.kind === 'markdown') {
      item = col({...wide, gap:8}, ...parseMd(it.block).map(markdown));
      md = true;
    } else if (it.kind === 'reasoning') {
      item = row({...wide, gap:12, items_stretch:true}, {w:2, fill:line},
        prose([{text:it.block.text, italic:true}], {...flex, color:muted}));
    } else if (it.kind === 'image') {
      item = label(`Image · ${it.block.mime}`, {color:muted});
    } else {
      item = tool(it.call, it.output, it.diff?.text);
    }
    if (it.role === 'user') item = row(wide, {w_frac:.15}, col({w_frac:.85, px:14, py:10, radius:10, fill:0xeef2fb}, item));
    items.push(md ? col({...wide, pb:10}, item) : item);
  }
  return col({...wide, gap:10}, ...items);
}

function transcript() {
  const chat = [];
  if (S.error) chat.push(label('Could not open session.'));
  if (S.rows.length > 0) chat.push({type:'virtual', key:'rows', count:S.rows.length,
    complete:!S.playing && S.tokens >= S.max, estimate:120, overscan:0.5, edge:0.25, gap:10, w_full:true});
  if (S.playing) chat.push({w:7, h:15, fill:accent});
  return col({...flex, key:'transcript', h_full:true, scroll:true}, row({...wide, justify_center:true},
    col({...wide, max_w:860, px:32, pt:32, pb:120, gap:10, selection:true}, ...chat)));
}

function setLiveFields(live) {
  S.playing = !!live.playing;
  S.speed = live.speed;
  S.speedFraction = live.speedFraction;
  S.tokens = live.tokens;
  S.max = live.max;
  if (live.frames) {
    S.frames = [];
    for (let i = 0; i < live.frames.length; i++) S.frames.push(live.frames[i]);
  } else {
    S.frames = [];
  }
  S.cpu = live.cpu == null ? null : live.cpu;
  S.ram = live.ram == null ? null : live.ram;
  S.open = live.open == null ? null : live.open;
  S.reload = live.reload == null ? null : live.reload;
}

function reset(state) {
  S.entries = state.entries || [];
  S.messages = [];
  S.orderVersion++;
  S.rowCache = new Map();
  S.rows = [];
  S.error = !!state.error;
  setLiveFields(state);
  const messages = state.messages || [];
  for (let i = 0; i < messages.length; i++) addMessage(messages[i]);
  return {order_version:S.orderVersion, keys:S.rows.map(r => r.key), versions:S.rows.map(r => r.version), estimates:S.rows.map(estimateRow)};
}

function delta(updates) {
  const firstNew = S.rows.length;
  const touched = new Set();
  for (const u of updates) {
    if (u.kind === 'message') {
      addMessage(u);
      continue;
    }
    const message = S.messages[S.messages.length - 1];
    if (u.kind === 'block') {
      touched.add(appendBlock(message, u.block));
    } else {
      const block = message.blocks[u.block_index];
      block.text += u.text;
      block.lines += newlineCount(u.text);
      block.md = null;
      touched.add(block.owner);
    }
  }
  const changed = [];
  for (const index of touched) {
    const row = S.rows[index];
    row.version++;
    if (index < firstNew) changed.push([index, row.version, estimateRow(row)]);
  }
  const appended = S.rows.slice(firstNew);
  return {order_version:S.orderVersion, changed,
    keys:appended.map(r => r.key), versions:appended.map(r => r.version), estimates:appended.map(estimateRow)};
}

function setLive(live) {
  setLiveFields(live);
}

function root() {
  return row({...wide, h_full:true, fill:0xfbfaf7},
    {type:'slot', name:'sidebar'}, {w:1, h_full:true, fill:line}, transcript());
}

function sidebar() {
  return sidebarView(S);
}

function pendingBlocks(index) {
  return S.rows[index]?.pending ?? [];
}

function messageNode(index) {
  const row = S.rows[index];
  if (!row) return null;
  const cached = S.rowCache.get(row.key);
  if (cached && cached.version === row.version) {
    S.jsCacheHits++;
    cached.node.cacheHit = true;
    return cached.node;
  }
  S.jsBuilds++;
  const node = buildRow(row);
  row.pending = null;
  S.rowCache.set(row.key, {version:row.version, node});
  return node;
}

function stats() {
  return {jsBuilds:S.jsBuilds, jsCacheHits:S.jsCacheHits};
}
