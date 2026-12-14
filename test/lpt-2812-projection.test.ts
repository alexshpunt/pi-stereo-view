import { describe, expect, it } from 'vitest';
import { chatWorkGroups, type ChatSourceRow, type ChatAgentTurn, type ChatWorkRow } from '../herdr/mods/stereo-view/chat-work-groups.js';

const row = (id: string, kind: ChatSourceRow['kind'], fields: Record<string, unknown> = {}) =>
  ({ id, kind, ...fields }) as ChatSourceRow;
const parts = (turn: ReturnType<typeof chatWorkGroups>[number]) => (turn as ChatAgentTurn).parts;
const state = (turn: ReturnType<typeof chatWorkGroups>[number]) => {
  const item = parts(turn)[0] as ChatWorkRow;
  return { label: item.label, state: item.state, members: item.memberIds };
};

describe('inline work in a conversation', () => {
  it('keeps each response in one bubble, with work and replies in their original order', () => {
    const rows = [row('u1', 'user'), row('r1', 'reasoning'), row('a1', 'assistant'),
      row('t1', 'tool'), row('a2', 'assistant'), row('u2', 'user'),
      row('t2', 'tool'), row('a3', 'assistant')];
    const sequence = chatWorkGroups(rows);
    expect(sequence.map(item => item.kind)).toEqual(['user', 'agent', 'user', 'agent']);
    expect(parts(sequence[1]).map(item => item.kind)).toEqual(['work', 'assistant', 'work', 'assistant']);
    expect(parts(sequence[1]).map(item => item.kind === 'work' ? item.memberIds : item.id))
      .toEqual([['r1'], 'a1', ['t1'], 'a2']);
    expect(parts(sequence[3]).map(item => item.kind === 'work' ? item.memberIds : item.id))
      .toEqual([['t2'], 'a3']);
  });

  it('starts thinking at request start rather than adding a pending reply skeleton', () => {
    const request = row('u', 'user', { timestamp: 100 });
    const placeholder = row('pending-reply', 'assistant', { placeholder: true });
    const sequence = chatWorkGroups([request, placeholder], { active: true, startedAt: 125 });
    expect(sequence.map(item => item.kind)).toEqual(['user', 'agent']);
    expect(parts(sequence[1])).toHaveLength(1);
    expect(parts(sequence[1])[0]).toMatchObject({ kind: 'work', state: 'thinking', label: 'thinking', startedAt: 125, memberIds: [] });
    const streaming = chatWorkGroups([request, row('r', 'reasoning', { timestamp: 300 })], { active: true, startedAt: 125 });
    expect(parts(streaming[1])[0]).toMatchObject({ state: 'thinking', startedAt: 125, memberIds: ['r'] });
  });

  it('shows a stopped incoming message as communication rather than work', () => {
    const rows = [row('u', 'user'), row('d', 'delivery', { timestamp: 200, delivery: { body: 'hello' } })];
    expect(parts(chatWorkGroups(rows)[1])).toEqual([
      expect.objectContaining({ kind: 'communication', communicationKind: 'message', memberIds: ['d'] }),
    ]);
  });

  it('folds thinking to thought and working to worked', () => {
    const user = row('u', 'user');
    const reasoning = row('r', 'reasoning');
    const tool = row('t', 'tool');
    const samples = [
      { rows: [user, reasoning], live: 'thinking', done: 'thought', members: ['r'] },
      { rows: [user, reasoning, tool], live: 'working', done: 'worked', members: ['r', 't'] },
      { rows: [user, tool], live: 'working', done: 'worked', members: ['t'] },
    ];
    for (const sample of samples) {
      expect(state(chatWorkGroups(sample.rows, { active: true, startedAt: 100 })[1]))
        .toEqual({ label: sample.live, state: sample.live, members: sample.members });
      expect(state(chatWorkGroups(sample.rows)[1]))
        .toEqual({ label: sample.done, state: 'done', members: sample.members });
    }
  });
});
