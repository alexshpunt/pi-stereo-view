/**
 * Project ordered history into Chat turns without changing the source.
 * Saved assistant stopReason marks a stopped run except for toolUse; the next
 * assistant/tool/reasoning row starts the reaction. Live state refines the tail.
 * Pi records no run-start marker: auto-continuation after a terminal stop and
 * an invisible assistant response are ambiguous in old sessions.
 * Mixed communication groups use the first member's kind and sender.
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
  /** @type {import('./chat-work-groups.js').ChatCommunicationRow | undefined} */
  let communication;
  /** @type {Map<string, import('./chat-work-groups.js').ChatWorkRow>} */
  const owners = new Map();
  /** @type {import('./chat-work-groups.js').ChatWorkRow | undefined} */
  let lastToolWork;
  let anchor = 'start';
  let lastKind = '';
  let workHasReasoning = false;
  let stopped = false;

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
    if (work.startedAt !== undefined && work.endedAt !== undefined && work.endedAt > work.startedAt) work.duration = work.endedAt - work.startedAt;
    work = undefined;
    workHasReasoning = false;
  };
  const createWork = () => {
    if (!work) {
      work = { id: `work:${anchor}`, kind: 'work', state: 'done', label: 'thought', memberIds: [], hasTools: false };
      ensureAgent().parts.push(work);
    }
    return work;
  };

  for (const row of rows) {
    if (row.pendingSend) { pending.push(row); continue; }
    if (row.kind === 'send-receipt' || (row.kind === 'assistant' && row.placeholder) || row.usageOnly ||
        (row.kind === 'reasoning' && row.id.endsWith('.usage') && row.text === 'Model usage')) continue;
    if (row.kind === 'user') {
      finishWork(row.timestamp);
      sequence.push(row);
      agent = undefined;
      communication = undefined;
      anchor = row.id;
      lastKind = 'user';
      stopped = false;
      continue;
    }
    if (row.kind === 'assistant') {
      finishWork(row.timestamp);
      communication = undefined;
      ensureAgent().parts.push(row);
      anchor = row.id;
      lastKind = 'assistant';
      stopped = row.stopReason !== undefined && row.stopReason !== 'toolUse';
      continue;
    }
    if (row.kind === 'reasoning' || row.kind === 'tool') {
      communication = undefined;
      stopped = false;
      const group = createWork();
      const firstMember = group.memberIds.length === 0;
      group.memberIds.push(row.id);
      if (row.kind === 'tool') {
        group.hasTools = true;
        lastToolWork = group;
        if (typeof row.callId === 'string') owners.set(row.callId, group);
      } else workHasReasoning = true;
      const start = row.kind === 'tool' ? row.startedAt : row.timestamp;
      if (firstMember && Number.isFinite(start)) group.startedAt = start;
      if (Number.isFinite(start) && (group.endedAt === undefined || start > group.endedAt)) group.endedAt = start;
      if (row.kind === 'tool' && Number.isFinite(row.startedAt) && Number.isFinite(row.durationMs)) {
        const end = row.startedAt + row.durationMs;
        if (group.endedAt === undefined || end > group.endedAt) group.endedAt = end;
      }
      if (row.stopReason && row.stopReason !== 'toolUse') stopped = true;
      lastKind = 'work';
      continue;
    }
    if (row.kind === 'delivery') {
      const kind = row.customType === 'stereo-ask-answer' ? 'answer' : row.customType === 'herdr-replica' ? row.agentKind === 'sub-agent' ? 'sub-agent' : 'replica'
        : row.customType === 'herdr-agents-wait' ? 'agents-stopped'
        : !row.customType && row.delivery ? 'message' : undefined;
      if (kind) {
        if (!stopped && work) {
          work.memberIds.push(row.id);
          lastKind = 'work';
        } else {
          finishWork(undefined);
          if (!communication) {
            communication = { id: `communication:${row.id}`, kind: 'communication', memberIds: [], communicationKind: kind,
              startedAt: row.timestamp, sender: row.sender ?? (kind === 'message' ? { name: row.delivery.name, address: row.delivery.address } : undefined) };
            ensureAgent().parts.push(communication);
          }
          communication.memberIds.push(row.id);
          if (Number.isFinite(row.timestamp)) communication.endedAt = row.timestamp;
          if (communication.startedAt !== undefined && communication.endedAt !== undefined && communication.endedAt > communication.startedAt) communication.duration = communication.endedAt - communication.startedAt;
          anchor = row.id;
          lastKind = 'communication';
        }
        continue;
      }
      const owner = typeof row.parentToolCallId === 'string' ? owners.get(row.parentToolCallId) : typeof row.requestId === 'string' ? owners.get(row.requestId) : undefined;
      const fallback = owner ?? lastToolWork;
      if (fallback && fallback.kind === 'work') fallback.memberIds.push(row.id);
      else { finishWork(row.timestamp); ensureAgent().parts.push(row); anchor = row.id; lastKind = 'other'; }
      continue;
    }
    finishWork(row.timestamp);
    communication = undefined;
    ensureAgent().parts.push(row);
    anchor = row.id;
    lastKind = 'other';
  }
  if (live.active && (lastKind === 'user' || lastKind === 'work')) {
    const group = createWork();
    if (agent?.parts[0] === group && live.startedAt !== undefined) group.startedAt = live.startedAt;
    group.state = group.hasTools || (!workHasReasoning && group.memberIds.length > 0) ? 'working' : 'thinking';
    group.label = group.state;
    group.endedAt = undefined;
  } else finishWork(undefined);
  return [...sequence, ...pending];
}
