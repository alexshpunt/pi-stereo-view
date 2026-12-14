/**
 * Project ordered RpcGuiHistory rows into Chat turns without changing the source.
 * `live.active` must come from the request lifecycle, not row streaming flags;
 * `live.startedAt` is the pending request's observed start in epoch milliseconds.
 * A work row's memberIds refer to the original projected rows. Pending sends
 * remain outside groups until delivered. Finished duration is undefined when
 * timestamps do not establish a positive duration; saved history can omit it.
 *
 * @param {readonly import('./chat-work-groups.js').ChatSourceRow[]} rows
 * @param {import('./chat-work-groups.js').ChatLiveContext} [live]
 * @returns {import('./chat-work-groups.js').ChatSequenceRow[]}
 */
export function chatWorkGroups(rows, live = { active: false }) {
  /** @type {import('./chat-work-groups.js').ChatSequenceRow[]} */
  const sequence = [];
  /** @type {import('./chat-work-groups.js').ChatSourceRow[]} */
  const pending = [];
  /** @type {import('./chat-work-groups.js').ChatAgentTurn | undefined} */
  let agent;
  /** @type {import('./chat-work-groups.js').ChatWorkRow | undefined} */
  let work;
  let anchor = 'start';
  let lastKind = '';
  let workHasReasoning = false;

  const ensureAgent = () => {
    if (!agent) {
      agent = { id: `agent:${anchor}`, kind: 'agent', parts: [] };
      sequence.push(agent);
    }
    return agent;
  };

  /** @param {number | undefined} boundary */
  const finishWork = boundary => {
    if (!work) return;
    work.state = 'done';
    work.label = work.hasTools || !workHasReasoning ? 'worked' : 'thought';
    if (Number.isFinite(boundary) && (work.endedAt === undefined || boundary > work.endedAt)) work.endedAt = boundary;
    if (work.startedAt !== undefined && work.endedAt !== undefined && work.endedAt > work.startedAt) {
      work.duration = work.endedAt - work.startedAt;
    }
    work = undefined;
    workHasReasoning = false;
  };

  for (const row of rows) {
    if (row.pendingSend) { pending.push(row); continue; }
    if (row.kind === 'send-receipt' || (row.kind === 'assistant' && row.placeholder) || row.usageOnly ||
        (row.kind === 'reasoning' && row.id.endsWith('.usage') && row.text === 'Model usage')) continue;

    if (row.kind === 'user') {
      finishWork(row.timestamp);
      sequence.push(row);
      agent = undefined;
      anchor = row.id;
      lastKind = 'user';
      continue;
    }
    if (row.kind === 'assistant') {
      finishWork(row.timestamp);
      ensureAgent().parts.push(row);
      anchor = row.id;
      lastKind = 'assistant';
      continue;
    }
    if (row.kind === 'reasoning' || row.kind === 'tool' || row.kind === 'delivery') {
      if (!work) {
        work = { id: `work:${anchor}`, kind: 'work', state: 'done', label: 'thought',
          memberIds: [], hasTools: false };
        ensureAgent().parts.push(work);
      }
      const firstMember = work.memberIds.length === 0;
      work.memberIds.push(row.id);
      if (row.kind === 'tool') work.hasTools = true;
      if (row.kind === 'reasoning') workHasReasoning = true;
      const start = row.kind === 'tool' ? row.startedAt : row.timestamp;
      if (firstMember && Number.isFinite(start)) work.startedAt = start;
      if (Number.isFinite(start) && (work.endedAt === undefined || start > work.endedAt)) work.endedAt = start;
      if (row.kind === 'tool' && Number.isFinite(row.startedAt) && Number.isFinite(row.durationMs)) {
        const end = row.startedAt + row.durationMs;
        if (work.endedAt === undefined || end > work.endedAt) work.endedAt = end;
      }
      lastKind = 'work';
      continue;
    }
    // Keep notices in the same agent bubble, but outside work-group members.
    finishWork(row.timestamp);
    ensureAgent().parts.push(row);
    anchor = row.id;
    lastKind = 'other';
  }

  if (live.active && (lastKind === 'user' || lastKind === 'work')) {
    if (!work) {
      work = { id: `work:${anchor}`, kind: 'work', state: 'thinking', label: 'thinking',
        memberIds: [], hasTools: false, startedAt: live.startedAt };
      ensureAgent().parts.push(work);
    }
    // The first group starts when the request was sent, before its first row.
    if (agent?.parts[0] === work && live.startedAt !== undefined) work.startedAt = live.startedAt;
    work.state = work.hasTools || (!workHasReasoning && work.memberIds.length > 0) ? 'working' : 'thinking';
    work.label = work.state;
    work.endedAt = undefined;
  } else {
    finishWork(undefined);
  }
  return [...sequence, ...pending];
}
