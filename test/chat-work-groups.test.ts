import { describe, expect, it } from 'vitest';
import { chatWorkGroups, type ChatSourceRow, type ChatAgentTurn, type ChatWorkRow } from '../herdr/mods/stereo-view/chat-work-groups.js';

const row = (id: string, kind: ChatSourceRow['kind'], fields: Record<string, unknown> = {}) =>
  ({ id, kind, ...fields }) as ChatSourceRow;
const agent = (value: ReturnType<typeof chatWorkGroups>[number]) => value as ChatAgentTurn;
const work = (value: ChatAgentTurn['parts'][number]) => value as ChatWorkRow;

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
