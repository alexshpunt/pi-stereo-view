import { describe, expect, it } from 'vitest';
import { chatWorkGroups, plannotatorSubject, type ChatSourceRow, type ChatAgentTurn, type ChatWorkRow } from '../herdr/mods/stereo-view/chat-work-groups.js';

const row = (id: string, kind: ChatSourceRow['kind'], fields: Record<string, unknown> = {}) =>
  ({ id, kind, ...fields }) as ChatSourceRow;
const agent = (value: ReturnType<typeof chatWorkGroups>[number]) => value as ChatAgentTurn;
const work = (value: ChatAgentTurn['parts'][number]) => value as ChatWorkRow;

describe('Plannotator communication', () => {
  const decision = { id: 'pn-12ab', subject: 'notes.md', outcome: 'Feedback', comments: 2, targets: ['/docs/notes.md'], body: 'Please revise.', switchedSession: null };
  const review = row('p', 'delivery', { delivery: { body: decision.body, plannotator: decision } });

  it('joins live work and folds with neighbouring stopped communications', () => {
    const live = chatWorkGroups([row('u', 'user'), row('t', 'tool'), review], { active: true, startedAt: 0 });
    expect(work(agent(live[1]).parts[0]).memberIds).toEqual(['t', 'p']);
    const stopped = chatWorkGroups([row('u', 'user'), row('a', 'assistant', { stopReason: 'stop' }), review,
      row('m', 'delivery', { delivery: { body: 'hi', name: 'agent' } }), row('reply', 'assistant')]);
    expect(agent(stopped[1]).parts).toMatchObject([{ id: 'a' }, { kind: 'communication', communicationKind: 'plannotator', memberIds: ['p', 'm'] }, { id: 'reply' }]);
  });

  it('formats bundles, paths, pull requests, web pages and last-message reviews', () => {
    const subject = (heading: string, ...targets: string[]) => plannotatorSubject({ subject: heading, targets });
    expect(subject('7 files: a, b +5 more', '/a', '/b')).toBe('7 files');
    expect(subject('ignored', '/docs/note.md')).toBe('note.md');
    expect(subject('ignored', '/docs/folder/')).toBe('folder');
    expect(subject('ignored', 'https://github.com/x/y/pull/318')).toBe('PR #318');
    expect(subject('ignored', 'https://gitlab.com/x/y/-/merge_requests/12')).toBe('MR !12');
    expect(subject('ignored', 'https://example.com/a/b')).toBe('example.com/a/b');
    expect(subject('last message')).toBe('last message');
  });
});
describe('rolling chat bursts', () => {
  const project = (rows: ChatSourceRow[], active = false) =>
    chatWorkGroups(rows, active ? { active: true, startedAt: 0 } : { active: false }, { splitAfterPause: true });
  const message = (id: string, timestamp: number) => row(id, 'delivery', { timestamp, delivery: { body: id, name: 'manager' } });

  it('uses a rolling window and splits exactly at two minutes', () => {
    const result = project([row('u', 'user'), row('a', 'assistant', { timestamp: 1000, stopReason: 'stop' }),
      message('m1', 91000), message('m2', 181000), message('m3', 301000)]);
    expect(result).toHaveLength(3);
    expect(agent(result[1])).toMatchObject({ startedAt: 1000, parts: [expect.anything(), { kind: 'communication', memberIds: ['m1', 'm2'] }] });
    expect(agent(result[2])).toMatchObject({ startedAt: 301000, parts: [{ kind: 'communication', memberIds: ['m3'] }] });
  });

  it('splits consecutive assistant messages only after the rolling pause', () => {
    const result = project([row('u', 'user'),
      row('a', 'assistant', { timestamp: 1000, stopReason: 'stop' }),
      row('b', 'assistant', { timestamp: 120999, stopReason: 'stop' }),
      row('c', 'assistant', { timestamp: 241000, stopReason: 'stop' })]);
    expect(result).toHaveLength(3);
    expect(agent(result[1])).toMatchObject({ startedAt: 1000, parts: [{ id: 'a' }, { id: 'b' }] });
    expect(agent(result[2])).toMatchObject({ startedAt: 241000, parts: [{ id: 'c' }] });
  });

  it('cuts active work at communications and repeats only tools still running', () => {
    const rows = [row('u', 'user'), row('t', 'tool', { callId: 'wait', startedAt: 1000, durationMs: 900000, resultTimestamp: 901000 }),
      message('m1', 181000), message('m2', 421000), row('a', 'assistant', { timestamp: 901000, stopReason: 'stop' })];
    const result = project(rows);
    expect(result).toHaveLength(4);
    expect(agent(result[1])).toMatchObject({ startedAt: 1000, parts: [{ kind: 'work', memberIds: ['t'], startedAt: 1000, endedAt: 181000, duration: 180000, label: 'worked' }] });
    expect(agent(result[2])).toMatchObject({ startedAt: 181000, parts: [{ kind: 'communication', memberIds: ['m1'] }, { kind: 'work', memberIds: ['t'], startedAt: 181000, endedAt: 421000, duration: 240000 }] });
    expect(agent(result[3])).toMatchObject({ startedAt: 421000, parts: [{ kind: 'communication', memberIds: ['m2'] }, { kind: 'work', memberIds: ['t'], startedAt: 421000, endedAt: 901000, duration: 480000 }, rows[4]] });
    const live = project(rows.slice(0, 4).map(r => r.id === 't' ? { ...r, durationMs: undefined, resultTimestamp: undefined } : r), true);
    expect(agent(live[1]).parts).toEqual(agent(result[1]).parts);
    expect(agent(live[2]).parts).toEqual(agent(result[2]).parts);
    expect(agent(live[3]).parts[1]).toMatchObject({ startedAt: 421000, state: 'working', memberIds: ['t'] });
  });

  it('continues thinking after a communication splits live and restored reasoning-only work', () => {
    const rows = [row('u', 'user'), row('r', 'reasoning', { timestamp: 1000 }), message('m', 121000)];
    const live = project(rows, true);
    expect(work(agent(live[1]).parts[0])).toMatchObject({ label: 'thought', startedAt: 1000, endedAt: 121000, memberIds: ['r'] });
    expect(agent(live[2]).parts[0]).toMatchObject({ kind: 'communication', memberIds: ['m'] });
    expect(work(agent(live[2]).parts[1])).toMatchObject({ state: 'thinking', label: 'thinking', startedAt: 121000, memberIds: [] });
    const restored = project([...rows, row('a', 'assistant', { timestamp: 122000, stopReason: 'stop' })]);
    expect(agent(restored[1]).parts).toEqual(agent(live[1]).parts);
    expect(work(agent(restored[2]).parts[1])).toMatchObject({ state: 'done', label: 'thought', startedAt: 121000, endedAt: 122000, duration: 1000, memberIds: [] });
  });
  it('continues thinking when the next reasoning row opens a burst', () => {
    const result = project([row('u', 'user'), row('r1', 'reasoning', { timestamp: 1000 }),
      row('r2', 'reasoning', { timestamp: 121000 })], true);
    expect(work(agent(result[1]).parts[0])).toMatchObject({ label: 'thought', memberIds: ['r1'], endedAt: 121000 });
    expect(work(agent(result[2]).parts[0])).toMatchObject({ label: 'thinking', memberIds: ['r2'], startedAt: 121000 });
  });
  it('does not repeat tools completed before the new burst', () => {
    const result = project([row('u', 'user'), row('done', 'tool', { startedAt: 1000, durationMs: 1000, resultTimestamp: 2000 }),
      row('running', 'tool', { startedAt: 3000 }), message('m', 123000)]);
    expect(work(agent(result[1]).parts[0]).memberIds).toEqual(['done', 'running']);
    expect(work(agent(result[2]).parts[1]).memberIds).toEqual(['running']);
  });

  it('does not split when a timestamp is unavailable', () => {
    const result = project([row('u', 'user'), row('a', 'assistant', { stopReason: 'stop' }),
      row('m', 'delivery', { delivery: { body: 'hello' } })]);
    expect(result).toHaveLength(2);
    expect(agent(result[1]).startedAt).toBeUndefined();
  });
  it('counts a tool finish without splitting a long command from its following text', () => {
    const result = project([row('u', 'user'), row('t', 'tool', { startedAt: 1000, durationMs: 121000, resultTimestamp: 122000 }),
      row('a', 'assistant', { timestamp: 123000, stopReason: 'stop' })]);
    expect(result).toHaveLength(2);
    expect(agent(result[1]).parts).toHaveLength(2);
  });

  it('uses the assistant entry end, not the start, for the next rolling window', () => {
    const result = project([row('u', 'user'),
      row('a', 'assistant', { timestamp: 1000, messageStartTimestamp: 1000, messageEndTimestamp: 181000, stopReason: 'stop' }),
      message('m1', 241000), message('m2', 361000)]);
    expect(result).toHaveLength(3);
    expect(agent(result[1]).parts).toHaveLength(2);
    expect(agent(result[2]).startedAt).toBe(361000);
  });

  it('keeps content blocks from the same streamed message in one bubble', () => {
    const result = project([row('u', 'user'),
      row('r', 'reasoning', { timestamp: 1000, messageStartTimestamp: 1000, messageEndTimestamp: 301000 }),
      row('a', 'assistant', { timestamp: 301000, messageStartTimestamp: 1000, messageEndTimestamp: 301000, stopReason: 'stop' })]);
    expect(result).toHaveLength(2);
    expect(agent(result[1]).parts).toHaveLength(2);
  });

  it('does not use a future assistant end or tool delivery before an interleaved message', () => {
    const result = project([row('u', 'user'),
      row('t', 'tool', { startedAt: 1000, messageStartTimestamp: 1000, messageEndTimestamp: 300000, resultTimestamp: 500000 }),
      message('m', 121000)]);
    expect(result).toHaveLength(3);
    expect(agent(result[2]).startedAt).toBe(121000);
    expect(work(agent(result[2]).parts[1]).memberIds).toEqual(['t']);
  });

  it('ignores background results for timing and keeps them with their owner', () => {
    const result = project([row('u', 'user'), row('t', 'tool', { callId: 'job', startedAt: 1000, durationMs: 1000 }),
      row('a', 'assistant', { timestamp: 3000, stopReason: 'stop' }),
      row('bg', 'delivery', { timestamp: 500000, customType: 'background', parentToolCallId: 'job' }), message('m', 510000)]);
    expect(result).toHaveLength(3);
    expect(work(agent(result[1]).parts[0]).memberIds).toEqual(['t', 'bg']);
    expect(agent(result[2])).toMatchObject({ startedAt: 510000, parts: [{ kind: 'communication', memberIds: ['m'] }] });
  });
});
describe('Chat work groups', () => {
  it('keeps stopped communications in place and folds consecutive arrivals', () => {
    const rows = [row('u', 'user'), row('a', 'assistant', { stopReason: 'stop', timestamp: 100 }),
      row('m', 'delivery', { timestamp: 200, delivery: { body: 'hello', name: 'manager' } }),
      row('s', 'delivery', { timestamp: 300, customType: 'herdr-replica', agentKind: 'replica', delivery: { body: 'done' } }),
      row('r', 'reasoning', { timestamp: 400 }), row('answer', 'assistant', { timestamp: 500, stopReason: 'stop' })];
    const parts = agent(chatWorkGroups(rows)[1]).parts;
    expect(parts[1]).toMatchObject({ kind: 'communication', memberIds: ['m', 's'], communicationKind: 'message', startedAt: 200, endedAt: 300, duration: 100 });
    expect(parts[2]).toMatchObject({ kind: 'work', label: 'thought', memberIds: ['r'] });
  });

  it('keeps incoming communication in a live thinking or working group without changing the label', () => {
    const message = row('m', 'delivery', { timestamp: 150, delivery: { body: 'hello' } });
    const thinking = chatWorkGroups([row('u', 'user'), row('r', 'reasoning', { timestamp: 100 }), message,
      row('r2', 'reasoning', { timestamp: 200 }), row('a', 'assistant', { timestamp: 300, stopReason: 'stop' })]);
    expect(agent(thinking[1]).parts[0]).toMatchObject({ kind: 'work', label: 'thought', memberIds: ['r', 'm', 'r2'] });
    const working = chatWorkGroups([row('u', 'user'), row('t', 'tool', { callId: 'call', stopReason: 'toolUse' }), message], { active: true, startedAt: 50 });
    expect(agent(working[1]).parts[0]).toMatchObject({ kind: 'work', label: 'working', memberIds: ['t', 'm'] });
  });

  it('attaches linked background output to its launch group without changing its duration', () => {
    const rows = [row('u', 'user'), row('t', 'tool', { callId: 'launch', startedAt: 100, durationMs: 50, stopReason: 'toolUse' }),
      row('a', 'assistant', { timestamp: 200, stopReason: 'stop' }),
      row('n', 'delivery', { customType: 'web-search-background-result', parentToolCallId: 'launch', timestamp: 300, delivery: { body: 'result' } })];
    expect(agent(chatWorkGroups(rows)[1]).parts).toEqual([
      expect.objectContaining({ kind: 'work', memberIds: ['t', 'n'], duration: 100 }), rows[2],
    ]);
  });

  it('attaches a late result to its launching work even after another user turn', () => {
    const result = chatWorkGroups([row('u', 'user'), row('t', 'tool', { callId: 'old', startedAt: 10 }),
      row('a', 'assistant', { stopReason: 'stop', timestamp: 20 }), row('u2', 'user', { timestamp: 30 }),
      row('t2', 'tool', { callId: 'new', startedAt: 40 }),
      row('n', 'delivery', { customType: 'background', parentToolCallId: 'old', delivery: { body: 'done' } })]);
    expect(work(agent(result[1]).parts[0]).memberIds).toEqual(['t', 'n']);
    expect(work(agent(result[3]).parts[0]).memberIds).toEqual(['t2']);
  });

  it('creates a live thinking group immediately and keeps its identity as reasoning arrives', () => {
    const user = row('u', 'user', { timestamp: 100 });
    const pending = chatWorkGroups([user], { active: true, startedAt: 200 });
    const first = work(agent(pending[1]).parts[0]);
    expect(first).toMatchObject({ kind: 'work', state: 'thinking', label: 'thinking', startedAt: 200, memberIds: [] });
    const streaming = chatWorkGroups([user, row('r', 'reasoning', { timestamp: 250, streaming: true })],
      { active: true, startedAt: 200 });
    expect(work(agent(streaming[1]).parts[0])).toMatchObject({ id: first.id, state: 'thinking', memberIds: ['r'] });
  });

  it('keeps initially empty reasoning and generating tool rows as real work', () => {
    const result = chatWorkGroups([row('u', 'user'),
      row('r', 'reasoning', { placeholder: true, streaming: true }),
      row('t', 'tool', { placeholder: true, status: 'generating' })], { active: true, startedAt: 10 });
    expect(work(agent(result[1]).parts[0])).toMatchObject({ state: 'working', memberIds: ['r', 't'], startedAt: 10 });
  });

  it('splits at assistant text while keeping the entire agent response in one bubble', () => {
    const rows = [row('u', 'user', { timestamp: 100 }), row('r', 'reasoning', { timestamp: 200 }),
      row('a', 'assistant', { timestamp: 300, text: 'answer' }),
      row('t', 'tool', { startedAt: 400, durationMs: 40, status: 'done' }),
      row('b', 'assistant', { timestamp: 500, text: 'answer again' })];
    const result = chatWorkGroups(rows);
    expect(result).toHaveLength(2);
    expect(agent(result[1]).parts).toEqual([
      expect.objectContaining({ kind: 'work', state: 'done', label: 'thought', startedAt: 200, endedAt: 300, duration: 100, memberIds: ['r'] }),
      rows[2],
      expect.objectContaining({ kind: 'work', state: 'done', label: 'worked', startedAt: 400, endedAt: 500, duration: 100, memberIds: ['t'] }),
      rows[4],
    ]);
  });

  it('joins reasoning, tools and delivered messages; excludes synthetic receipts and usage rows', () => {
    const rows = [row('u', 'user'), row('u.send-receipt', 'send-receipt'),
      row('r', 'reasoning', { timestamp: 100 }), row('d', 'delivery', { timestamp: 120, delivery: { body: 'hello' } }),
      row('t', 'tool', { startedAt: 130, durationMs: 20 }), row('m.usage', 'reasoning', { text: 'Model usage' })];
    const live = chatWorkGroups(rows, { active: true, startedAt: 100 });
    expect(work(agent(live[1]).parts[0])).toMatchObject({ state: 'working', label: 'working', startedAt: 100, memberIds: ['r', 'd', 't'] });
    const done = chatWorkGroups(rows);
    expect(work(agent(done[1]).parts[0])).toMatchObject({ state: 'done', label: 'worked', endedAt: 150 });
  });

  it('ends work at a steer and puts subsequent work in a separate bubble', () => {
    const steer = row('s', 'user', { timestamp: 300, sendReceipt: { mode: 'steer' } });
    const result = chatWorkGroups([row('u', 'user'), row('t', 'tool', { startedAt: 100 }), steer,
      row('r', 'reasoning', { timestamp: 400 }), row('a', 'assistant', { timestamp: 500 })]);
    expect(result).toHaveLength(4);
    expect(work(agent(result[1]).parts[0])).toMatchObject({ state: 'done', endedAt: 300 });
    expect(result[2]).toBe(steer);
    expect(work(agent(result[3]).parts[0])).toMatchObject({ label: 'thought', memberIds: ['r'] });
  });

  it('keeps notices and later agent text in one bubble', () => {
    const notice = row('n', 'notice');
    const result = chatWorkGroups([row('u', 'user'), row('r', 'reasoning', { timestamp: 100 }),
      notice, row('a', 'assistant', { timestamp: 200 })]);
    expect(result).toHaveLength(2);
    expect(agent(result[1]).parts.map(part => part.id)).toEqual(['work:u', 'n', 'a']);
  });

  it('does not fabricate missing saved timestamps or a pending reply without a live request', () => {
    const rows = [row('u', 'user'), row('r', 'reasoning'), row('a', 'assistant')];
    const item = work(agent(chatWorkGroups(rows)[1]).parts[0]);
    expect(item.startedAt).toBeUndefined();
    expect(item.endedAt).toBeUndefined();
    expect(item.duration).toBeUndefined();
    const sameTime = chatWorkGroups([row('u', 'user'), row('r', 'reasoning', { timestamp: 100 }),
      row('a', 'assistant', { timestamp: 100 })]);
    expect(work(agent(sameTime[1]).parts[0]).duration).toBeUndefined();
    expect(chatWorkGroups([row('u', 'user')])).toHaveLength(1);
  });

  it('preserves queued sends outside the active group without splitting it', () => {
    const rows = Object.freeze([Object.freeze(row('u', 'user')),
      Object.freeze(row('queued', 'user', { pendingSend: { id: 'q' } })),
      Object.freeze(row('r', 'reasoning', { timestamp: 100 }))]);
    const result = chatWorkGroups(rows, { active: true, startedAt: 100 });
    expect(result).toHaveLength(3);
    expect(work(agent(result[1]).parts[0]).memberIds).toEqual(['r']);
    expect(result[2]).toBe(rows[1]);
    expect(rows[2]).not.toHaveProperty('memberIds');
  });
});
