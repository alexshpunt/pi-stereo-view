import { View, div } from 'gpui-kit';
import { h_flex, v_flex, TextView, ScrollHandle, SliderState, Slider, SliderTrack, SliderIndicator, SliderThumb } from 'gpui-base';
import { checking, props, spawnStream } from 'herdr';

const line = '#e4e0d8', muted = '#7d786f', accent = '#3b6fd8', paper = '#ffffff';
const label = text => div().text_color(muted).child(text);
const heading = text => label(text).text_size(11).font_semibold().mx(16).mt(16).mb(8);
const card = () => v_flex().flex_none().rounded(8).border_1().border_color(line).bg(paper).overflow_hidden();
const mono = () => div().font_family('Consolas').text_size(12.5).line_height('19px');

function tool(block, output, diff) {
  const box = card().mb(10);
  let arg = '';
  if (block.kind === 'tool_call') {
    try {
      const args = JSON.parse(block.text.replace(/▌$/, ''));
      arg = [args.command, args.path, args.query, args.url, args.pattern].find(v => typeof v === 'string') ?? '';
    } catch { /* Do not expose partial JSON while arguments stream. */ }
    if (block.text.endsWith('▌')) arg += '▌';
  }
  box.child(h_flex().items_center().gap(8).px(12).py(7).text_size(13)
    .child(div().font_semibold().child(block.name || 'Diff'))
    .child(mono().flex_1().min_w(0).text_color(muted).child(arg)));
  if (output || diff) {
    const body = v_flex().border_t_1().border_color(line).px(12).py(10).bg('#f6f4ef');
    if (output) body.child(mono().child(output.text));
    if (diff) for (const row of diff.text.trimEnd().split('\n')) {
      const color = row.startsWith('+') ? '#2f7d32' : row.startsWith('-') ? '#b3261e' : '#2b2a27';
      body.child(mono().text_color(color).child(row || ' '));
    }
    box.child(body);
  }
  return box;
}

function transcript(rows) {
  const chat = v_flex().w_full().max_w(860).flex_none().px(32).pt(32).pb(120).line_height('22px');
  for (let i = 0; i < rows.length; i++) {
    const b = rows[i];
    if (b.kind === 'tool_call' || b.kind === 'tool_output' || b.kind === 'diff') {
      let out = b.kind === 'tool_output' ? b : null;
      if (b.kind === 'tool_call' && rows[i+1]?.kind === 'tool_output' && rows[i+1].name === b.name) out = rows[++i];
      const diff = b.kind === 'diff' ? b : rows[i+1]?.kind === 'diff' ? rows[++i] : null;
      chat.child(tool(b, out, diff));
    } else if (b.role === 'user') {
      chat.child(div().ml('15%').px(14).py(10).rounded(10).bg('#eef2fb').mb(20).child(b.text));
    } else if (b.kind === 'reasoning') {
      chat.child(label(b.text).italic().border_l_2().border_color(line).pl(12).mb(10));
    } else {
      chat.child(div().mb(20).child(b.kind === 'image' ? label(`[image: ${b.name}]`) :
        TextView.markdown(`message-${i}`,b.text).scrollable(false).raw_html(false).static_code('panel',12.5).unified_typography(true)));
    }
  }
  return chat;
}

export default class Playground extends View {
  init(_, cx) {
    this.sessions = [];
    this.blocks = [];
    this.frames = [];
    this.pos = this.total = 0;
    this.scroll = ScrollHandle.new();
    this.slider = SliderState.new({min:10, max:640, step:10, value:80});
    this.slider.on('change', (_, context) => context.notify());
    if (checking()) return;
    const config = props();
    this.reader = spawnStream(config.reader, config.args, {on:''});
    this.reader.onLine(line => this.receive(JSON.parse(line)));
    this.reader.onExit(exit => { if (!exit.killed) console.error(exit.error || exit.stderr); });
    const processStats = spawnStream('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',config.sampler]);
    processStats.onLine(line => { this.usage = JSON.parse(line); });
    processStats.onExit(exit => { if (!exit.killed) console.error(exit.error || exit.stderr); });
    cx.timer.every(16, context => {
      const now = Date.now();
      if (this.playing) {
        this.pos = Math.min(this.total, this.pos + (now-this.last)*this.slider.value()/1000);
        this.playing = this.pos < this.total;
      }
      this.last = now;
      context.notify();
    });
  }

  open(index) {
    if (this.loading) return;
    this.loading = Date.now();
    this.pending = [];
    this.reader.write(String(index));
  }

  receive(msg) {
    if (msg.title !== undefined) this.sessions.push(msg);
    else if (msg.ready) this.open(0);
    else if (msg.kind) this.pending.push({...msg, tokens:[]});
    else if (msg.tokens) this.pending[this.pending.length-1].tokens.push(...msg.tokens);
    else if (msg.opened !== undefined) {
      this.blocks = this.pending;
      this.selected = msg.opened;
      this.turn = Math.max(0, this.blocks.map(b=>b.role).lastIndexOf('user'));
      this.total = this.blocks.slice(this.turn+1).reduce((n,b) => n+b.tokens.length,0);
      this.openStart = this.loading;
      this.loading = null;
      this.restart();
    }
  }

  restart() {
    this.history = false;
    this.frames = [];
    this.frame = null;
    this.pos = 0;
    this.last = Date.now();
    this.playing = true;
    this.follow = true;
  }

  rows() {
    let left = Math.floor(this.pos);
    if (!this.blocks.length) return [];
    const rows = this.blocks.slice(this.history ? 0 : this.turn, this.turn+1).map(b=>({...b,text:b.tokens.join('')}));
    for (const b of this.blocks.slice(this.turn+1)) {
      if (left <= 0 && this.pos < this.total) break;
      const text = left >= b.tokens.length ? (b.full ??= b.tokens.join('')) : b.tokens.slice(0,left).join('');
      rows.push({...b,text});
      left -= b.tokens.length;
    }
    if (this.playing && rows.length && Date.now()%1000 < 500) rows[rows.length-1].text += '▌';
    return rows;
  }

  controls() {
    const button = (id, title, action, active) => div().id(id).role('button').accessibility_label(title)
      .cursor_pointer().border_1().rounded(6).px(9).py(5).text_size(13)
      .border_color(active ? accent : line).bg(active ? accent : paper).text_color(active ? paper : '#2b2a27')
      .hover(s => s.border_color('#c9c3b8')).on_click((_,cx) => { action(); cx.notify(); }).child(title);
    const speed = this.slider;
    return v_flex().border_t_1().border_color(line).px(16).py(12).gap(8)
      .child(h_flex().gap(6)
        .child(button('play', this.playing ? 'Pause' : 'Play', () => {
          if (this.pos === this.total) this.restart();
          else this.playing = !this.playing;
        },true))
        .child(button('restart','Restart', () => this.restart()))
        .child(button('history','Full history', () => { this.history=true; this.pos=this.total; this.playing=false; this.follow=true; this.lastPosition=null; })))
      .child(h_flex().gap(14).items_center().child(label('Speed'))
        .child(Slider.new(speed).flex_1().child(SliderTrack.new(speed).flex().items_center().h(24).w_full()
          .child(SliderIndicator.new(speed).relative().w_full().h(5).rounded(3).bg('#d4d0c8')
            .range_style(s => s.rounded(3).bg(accent)).child(SliderThumb.new(speed).size(14).rounded(7).bg(accent).ml(-7).mt(-4.5)))))
        .child(`${speed.value()} tok/s`));
  }

  stats() {
    const graph = h_flex().h(32).items_end().gap(1).mt(4).mb(6);
    const frames = this.frames;
    for (let i=0;i<60;i++) graph.child(div().flex_1().h(Math.max(1,Math.min(32, (frames[i+frames.length-60] ?? 0)*32/50))).bg('#9fb6e6'));
    const sorted = [...frames].sort((a,b) => a-b);
    const percentile = p => sorted[Math.ceil(sorted.length*p)-1]?.toFixed(1);
    const stats = v_flex().px(16).pb(16).gap(4).text_size(13).child(graph);
    const row = (key,value) => stats.child(h_flex().justify_between().child(label(key)).child(value ?? '—'));
    row('FPS', frames.length ? String(Math.round(frames.length*1000/frames.reduce((a,b)=>a+b))) : null);
    row('Frame p50 / p95', frames.length ? `${percentile(.5)} / ${percentile(.95)} ms` : null);
    row('CPU', this.usage && `${this.usage.cpu.toFixed(1)} %`);
    row('RAM', this.usage && `${this.usage.ram} MiB`);
    row('Session open', this.openMs != null ? `${this.openMs} ms` : null);
    row('Streamed', `${Math.floor(this.pos)} / ${this.total} tok`);
    return stats;
  }

  render() {
    const now = Date.now();
    if (this.openStart) { this.openMs = now-this.openStart; this.openStart = null; }
    if (this.playing && this.frame && now > this.frame) {
      this.frames.push(now-this.frame);
      if (this.frames.length>60) this.frames.shift();
    }
    this.frame = this.playing ? now : null;
    const list = div().id('sessions').flex_1().min_h(0).overflow_y_scroll().px(8);
    this.sessions.forEach((s,i) => list.child(v_flex().id(`session-${i}`).cursor_pointer().mb(2).px(10).py(8).rounded(6)
      .when(this.selected===i, el=>el.bg(paper).border_l_3().border_color(accent).pl(7))
      .hover(el=>el.bg('#e9e6df')).on_click(()=>this.open(i))
      .child(div().font_medium().truncate().child(s.title)).child(label(s.meta).mt(2).text_size(12))));
    const side = v_flex().w('20%').min_w(260).flex_none().h_full().bg('#f3f1ec').border_r_1().border_color(line)
      .child(card().mx(16).mt(16).px(12).py(10).text_size(15).font_semibold().child('QuickJS + GPUI'))
      .child(heading('SESSIONS')).child(list).child(this.controls()).child(heading('STATS')).child(this.stats());
    if (this.follow && this.lastPosition !== this.pos) this.scroll.scroll_to_item(1);
    this.lastPosition = this.pos;
    const main = v_flex().id(this.history ? 'complete' : this.total && this.usage ? 'loaded' : 'chat')
      .role('group').accessibility_label('Transcript').flex_1().min_w(0).h_full().items_center().overflow_y_scroll().track_scroll(this.scroll)
      .on_scroll_change(({offset,content_size,viewport_size}) => {
        this.follow = offset.y + viewport_size.height >= content_size.height-40;
      }).child(transcript(this.rows())).child(div().h(1).flex_none());
    return h_flex().size_full().bg('#fbfaf7').text_color('#2b2a27').font_family('Segoe UI').text_size(14)
      .child(side).child(main);
  }
}
