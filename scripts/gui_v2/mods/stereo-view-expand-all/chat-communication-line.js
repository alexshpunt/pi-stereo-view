import { plannotatorSubject } from "./chat-work-groups.js";
export { plannotatorSubject } from "./chat-work-groups.js";
import { renderWorkLine } from "./chat-work-line.js";

const plain = text => ({ text });

function singleLabel(part, lookup, clock, labelWeight) {
  const person = text => ({ text, weight: labelWeight });
  const id = part.memberIds[0];
  const sender = lookup.getSender(id) ?? part.sender;
  const row = lookup.getState(id);
  const name = sender?.name || sender?.address;
  let segments;
  switch (part.communicationKind) {
    case "plannotator": {
      const decision = row?.plannotator;
      if (!decision) { segments = [plain("Review from you")]; break; }
      segments = [plain("Review from you: "), { text: decision.outcome, weight: labelWeight, truncate: false },
        ...(decision.comments ? [plain(`, ${decision.comments} ${decision.comments === 1 ? "comment" : "comments"}`)] : []),
        plain(" · "), { text: plannotatorSubject(decision), truncate: true }];
      break;
    }
    case "message":
      segments = name ? [plain("Message from "), person(name)] : [plain("Message")];
      break;
    case "replica":
    case "sub-agent": {
      const kind = part.communicationKind === "replica" ? "Replica" : "Sub-agent";
      const agent = name || row?.caption?.split(" · ")[0];
      const state = row?.title?.startsWith(`${kind} `) ? row.title.slice(kind.length + 1) : "stopped";
      segments = agent ? [plain(`${kind} `), person(agent), plain(` ${state}`)] : [plain(`${kind} ${state}`)];
      break;
    }
    case "agents-stopped":
      segments = row?.caption ? [plain(`${row.title || "Herdr agents stopped"}: `), person(row.caption)] : [plain(row?.title || "Herdr agents stopped")];
      break;
    case "answer":
      segments = [plain("Answer from you")];
      break;
  }
  if (clock) segments.push(plain(` ${clock}`));
  return segments;
}

/**
 * Paint a stopped communication part. `lookup` adapts source row IDs:
 * - getSender(id) returns { name?, address? } or undefined;
 * - getState(id) returns { title?, caption? } or undefined;
 * - getText(id) returns the full message text for the caller's single-row body.
 * The caller supplies the formatted clock, typography label weight, disclosure
 * state and painted body. Set `opensBubble` when the bubble header already shows
 * the first row's clock. Group bodies contain the existing History rows.
 */
export function renderCommunicationLine({ part, lookup, clock, labelWeight, opensBubble = false, ...props }) {
  const grouped = part.memberIds.length > 1;
  const milliseconds = grouped && Number.isFinite(part.duration) && part.duration >= 1000 ? part.duration : undefined;
  const label = grouped ? (milliseconds === undefined ? "Communicated" : "Communicated for")
    : singleLabel(part, lookup, opensBubble ? undefined : clock, labelWeight);
  return renderWorkLine({ ...props, id: part.id, label, milliseconds, live: false, frame: 0 });
}
