// Exact-layout natural-width probe for the ask peek (LPT-3043) and the passive shared-peek probe
// (LPT-3054). Both use the same content-sized tree built from the real form primitives, without
// handlers, focus or a live controller. The passive probe measures every frozen step (including
// full visible context and the frozen draft's current configuration) at current typography, then
// reports a finite positive unzoomed DIP form-box width without App borders.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { widthButton, widthLines, widthText } from "./rpc-ask-peek-width.js";
import { PEEK_CONTEXT_GAP, peekQuestionWidthProbe } from "./rpc-ask-form-question.js";
import { isAnswered, stepsOf } from "./rpc-ask-form-model.js";
import { AskWidthLookup } from "./rpc-ask-width-lookup.js";

/** Peek spacing, tab underline and review row gaps, in DIP (shared with AskFormOccupant). */
export const PEEK = { side: 12, top: 8, bottom: 10, tabGap: 16, tabHeight: 32, underline: 2, footerGap: 10, reviewGap: 12 };

function tabsRow(ctx, flow, form, step) {
  const bodyRole = ctx.typography.roles["composer.body"];
  const sectionRole = ctx.typography.roles["composer.section"];
  const metaRole = ctx.typography.roles["composer.meta"];
  const tabs = h_flex().flex_none().items_center().gap(PEEK.tabGap);
  const onReview = step >= flow.questions.length;
  [...flow.questions, null].forEach((item, index) => {
    const current = onReview ? item === null : index === step;
    const tab = h_flex().flex_none().items_center().gap(4);
    if (item) tab.child(widthText(metaRole, isAnswered(form, item) ? "✓" : String(index + 1)));
    tab.child(widthText(current ? sectionRole : bodyRole, item?.label ?? "Review"));
    tabs.child(tab);
  });
  return tabs;
}

function reviewList(ctx, flow, form) {
  const bodyRole = ctx.typography.roles["composer.body"];
  const sectionRole = ctx.typography.roles["composer.section"];
  const list = v_flex().flex_none().items_start().gap(PEEK.reviewGap);
  flow.questions.forEach(item => {
    const answer = form.answers[item.id];
    const chosen = (answer?.values ?? []).map(value => item.options.find(option => option.value === value)?.label ?? value);
    if (answer?.customSelected && answer.customText?.trim()) chosen.push(answer.customText.trim());
    list.child(v_flex().flex_none().items_start()
      .child(widthLines(bodyRole, item.label))
      .child(widthLines(sectionRole, chosen.join(", ") || "—")));
  });
  return list;
}

function footerBlock(ctx, flow, form, { onReview, status, statusUnconfirmed }) {
  const bodyRole = ctx.typography.roles["composer.body"];
  const metaRole = ctx.typography.roles["composer.meta"];
  const multi = flow.questions.length > 1;
  const foot = v_flex().flex_none().items_start().pt(PEEK.footerGap);
  if (status) {
    const row = h_flex().flex_none().items_center().gap(4).pb(4).child(widthLines(bodyRole, status));
    if (statusUnconfirmed) row.child(widthButton(ctx, "Check again"));
    foot.child(row);
  }
  const actions = h_flex().flex_none().items_center().gap(4)
    .child(widthButton(ctx, form.guard === "dismiss" ? "Confirm cancel" : "Cancel", { quiet: true }));
  if (!multi) actions.child(widthText(metaRole, `1–${flow.questions[0]?.options?.length ?? 0} choose · Enter sends`));
  actions.child(div().flex_none());
  if ((multi || onReview) && form.step > 0) actions.child(widthButton(ctx, "Back", { quiet: true }));
  if (multi && !onReview) actions.child(widthButton(ctx, "Skip", { quiet: true }));
  const label = onReview || !multi ? "Send" : form.step === flow.questions.length - 1 ? "Review" : "Next";
  actions.child(widthButton(ctx, label, { primary: true }));
  foot.child(actions);
  return foot;
}

function stepContent(ctx, flow, form, step, onReview, question, { status, statusUnconfirmed }) {
  const content = v_flex().flex_none().items_start();
  if (flow.questions.length > 1) content.child(tabsRow(ctx, flow, form, step));
  content.child(onReview ? reviewList(ctx, flow, form) : peekQuestionWidthProbe(ctx, question));
  content.child(footerBlock(ctx, flow, form, { onReview, status, statusUnconfirmed }));
  return content;
}

/** The active single-step natural-width probe (LPT-3043), shared verbatim with the passive probe. */
export function peekWidthProbeTree({ ctx, flow, form, step, onReview, question, status, statusUnconfirmed, sequenceId, onSizeChange }) {
  const probe = v_flex().id(sequenceId).flex_none().items_start().px(PEEK.side).pt(PEEK.top).pb(PEEK.bottom);
  if (onSizeChange) probe.on_size_change(onSizeChange);
  probe.child(stepContent(ctx, flow, form, step, onReview, question, { status, statusUnconfirmed }));
  return probe;
}

/** Hidden absolute wrapper for a content-sized natural-width probe. */
export function hiddenWidthProbeWrapper(probe, wrapperId = "rpc-ask-peek-width-measure") {
  return h_flex().id(wrapperId).absolute().left_0().top_0().w(100000).opacity(0).flex_none().child(probe);
}

function frozenContext(contexts, question) {
  const entry = contexts?.get(question.id);
  return entry ?? { text: question.context ?? "", total: (question.context ?? "").length, state: "done" };
}

function passiveCtx(ctxBase, contexts, flow, form) {
  return {
    ...ctxBase, flow, form,
    lineHeight: ctxBase.typography.roles["composer.body"].lineHeightDip,
    placement: "peek", compact: false,
    controller: {
      contexts: { entry: (_targetFlow, question) => frozenContext(contexts, question) },
      images: undefined, answerInComposer: false, textareaFlow: undefined,
    },
  };
}

/**
 * The passive shared-peek probe: every frozen step of `basis.flow` (with its frozen draft answers,
 * types and comments, and full visible context) in one content-sized tree. The outer width is the
 * maximum step width plus the form's own padding; App adds its borders, cap and centering.
 */
export function renderFrozenPeekWidthProbe({ basis, typography, t, palette, zoom = 1, renderKey, onSize }) {
  const { flow, form: baseForm, contexts } = basis;
  const steps = stepsOf(flow, baseForm);
  const probe = v_flex().id(`rpc-ask-width-probe-${renderKey}`).flex_none().items_start().px(PEEK.side).pt(PEEK.top).pb(PEEK.bottom)
    .on_size_change(size => {
      const width = size.width / (zoom || 1);
      if (Number.isFinite(width) && width > 0) onSize?.(width);
    });
  const baseCtx = { typography, t, palette };
  for (const step of steps) {
    const onReview = step === flow.questions.length;
    const question = onReview ? undefined : flow.questions[step];
    const form = {
      step, answers: baseForm.answers, types: baseForm.types, skipped: baseForm.skipped, comments: baseForm.comments,
      editor: null, jump: false, guard: "", notice: "", phase: "editing", imageNotice: undefined,
    };
    const ctx = passiveCtx(baseCtx, contexts, flow, form);
    probe.child(stepContent(ctx, flow, form, step, onReview, question, { status: undefined, statusUnconfirmed: false }));
  }
  return probe;
}

/**
 * The passive probe copy's view-side controller (mod prop `peekWidthProbe: true`). App drives it
 * with JSON commands on nextCommand() and renders its returned hidden tree in an opacity-0 layer.
 */
export class AskWidthProbe {
  constructor({ host, palette, wake }) {
    this.host = host;
    this.palette = palette;
    this.wake = wake;
    this.closed = false;
    this.lookup = new AskWidthLookup({
      spawnStream: (...args) => host.spawnStream?.(...args),
      send: reply => host.run?.("terminal.peek.width", reply),
      typographyRevision: () => this.host.typography?.()?.revision ?? null,
    });
    this.lookup.onReadyChange = () => { if (!this.closed) { try { this.wake?.(); } catch { /* host is gone */ } } };
  }

  handle(raw) {
    if (this.closed) return;
    this.lookup.handleCommand(raw);
  }

  render() {
    const entries = this.lookup.readyBases();
    if (!entries.length) return div().id("rpc-ask-width-probe-empty");
    const typography = this.host.typography?.();
    const t = this.host.theme?.();
    const zoomValue = this.host.settings?.()?.zoom;
    const zoom = typeof zoomValue === "number" && zoomValue > 0 ? zoomValue : 1;
    if (!typography || !t) return div().id("rpc-ask-width-probe-empty");
    const palette = this.palette(t);
    const typographyRevision = Number.isFinite(typography.revision) ? typography.revision : null;
    const root = div().id("rpc-ask-width-probe-layer").relative().w(1).h(1);
    for (const { key, basis } of entries) {
      const renderKey = `${basis.generation}-${typographyRevision ?? "0"}-${zoom}`;
      const probe = renderFrozenPeekWidthProbe({
        basis, typography, t, palette, zoom, renderKey,
        onSize: width => this.lookup.reportBasisWidth(key, width, typographyRevision),
      });
      root.child(h_flex().id(`rpc-ask-width-measure-${renderKey}`).absolute().left_0().top_0().w(100000).opacity(0).flex_none().child(probe));
    }
    return root;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.lookup.close();
  }
}
