// A TEST FIXTURE, not the ask_user form: an exclusive dock occupant that stands in for a form (mockup preset 5), so the dock
// host's strip-next-to-a-form behavior can be checked in unit tests and in a real App. LPT-2229 builds the real form as its own
// occupant; nothing here is product code, and nothing in the terminals dock knows about it.
//
// Shape of the mockup's `.ask` section: a header with the title, a question with two options, and Cancel and Submit in a footer.
// The body scrolls inside a height cap, so the form is never taller than its room.
//
// It imports only the host's builders (mocked in tests), so one file serves the unit tests and the staged mod of a native run.
import { div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";

export const FORM_FIXTURE_ID = "ask-fixture";
export const FORM_TITLE = "ask_user · Greenhouse";
export const FORM_QUESTION = "Which bench should I check first?";
export const FORM_OPTIONS = ["East bench", "West bench"];
const FORM_MAX_HEIGHT = 260;
const HEADER_HEIGHT = 28;
const PAD = { x: 12, top: 4, bottom: 8 };
const OPTION_HEIGHT = 28;
const OPTION_GAP = 0;
const RADIO = 12;
const RADIO_DOT = 6;
const RADIUS = 8;

export class FormFixtureOccupant {
  /**
   * @param {{ isOpen: () => boolean, plate: (t: object) => string, order?: number }} options
   *   `isOpen` says whether the form is asked for; Cancel and Submit close it until `isOpen` has gone false and true again.
   */
  constructor({ isOpen, plate, order = 10 }) {
    this.isOpen = isOpen;
    this.plate = plate;
    this.id = FORM_FIXTURE_ID;
    this.order = order;
    this.priority = "exclusive";
    this.dismissed = false;
    this.choice = -1;
    this.submitted = undefined;
  }

  visible() {
    if (!this.isOpen()) {
      this.dismissed = false;
      this.choice = -1;
      return false;
    }
    return !this.dismissed;
  }

  pick(index) { this.choice = index; }

  cancel() { this.dismissed = true; this.submitted = undefined; }

  submit() {
    if (this.choice < 0) return;
    this.submitted = FORM_OPTIONS[this.choice];
    this.dismissed = true;
  }

  probe() { return { choice: this.choice, dismissed: this.dismissed }; }

  render(_mode, ctx) {
    const { t, typography } = ctx;
    const size = typography.uiSize;
    const cap = Number.isFinite(ctx.height) ? Math.min(FORM_MAX_HEIGHT, Math.max(HEADER_HEIGHT + OPTION_HEIGHT, Math.floor(ctx.height))) : FORM_MAX_HEIGHT;
    const header = h_flex().w_full().h(HEADER_HEIGHT).flex_none().items_center().px(PAD.x).pt(PAD.top).text_size(size).text_color(t.muted)
      .child(div().flex_1().min_w(0).truncate().child(FORM_TITLE));
    const options = v_flex().w_full().min_w(0).gap(OPTION_GAP);
    FORM_OPTIONS.forEach((label, index) => {
      const selected = this.choice === index;
      options.child(Button.new(`rpc-form-fixture-option-${index}`).w_full().h(OPTION_HEIGHT).flex_none().px(6).rounded(6)
        .cursor_pointer().justify_start().hover(style => style.bg(t.hover))
        .focus(style => style.border_2().border_color(t.accent))
        .accessibility_label(`${label}${selected ? ", selected" : ""}`)
        .on_click(() => { this.pick(index); ctx.wake(); })
        .child(h_flex().w_full().min_w(0).items_center().gap(8).text_size(size).text_color(t.foreground)
          .child(div().size(RADIO).flex_none().rounded_full().border_1().border_color(selected ? t.accent : t.muted)
            .items_center().justify_center()
            .child(selected ? div().size(RADIO_DOT).rounded_full().bg(t.accent) : div().size(RADIO_DOT)))
          .child(div().flex_1().min_w(0).truncate().child(label))));
    });
    const body = v_flex().w_full().min_w(0).px(PAD.x).pb(PAD.bottom).gap(4).text_size(size)
      .child(div().w_full().min_w(0).text_color(t.foreground).child(FORM_QUESTION)).child(options);
    const canSubmit = this.choice >= 0;
    const footer = h_flex().w_full().flex_none().justify_end().gap(6).px(8).pb(8)
      .child(Button.new("rpc-form-fixture-cancel").h(OPTION_HEIGHT).px(10).rounded(6).cursor_pointer()
        .hover(style => style.bg(t.hover)).focus(style => style.border_2().border_color(t.accent))
        .text_size(size).text_color(t.muted).on_click(() => { this.cancel(); ctx.wake(); }).child("Cancel form"))
      .child(Button.new("rpc-form-fixture-submit").h(OPTION_HEIGHT).px(10).rounded(6)
        .text_size(size).bg(canSubmit ? t.foreground : t.hover).text_color(canSubmit ? t.background : t.dim ?? t.muted)
        .accessibility_label(canSubmit ? "Submit answers" : "Submit answers, unavailable: choose an option")
        .on_click(() => { this.submit(); ctx.wake(); }).child("Submit answers"));
    return v_flex().id("rpc-form-fixture").w_full().min_w(0).max_h(cap).rounded(RADIUS).overflow_hidden().bg(this.plate(t))
      .child(header)
      .child(div().id("rpc-form-fixture-body").w_full().min_w(0).min_h(0).flex_1().overflow_y_scroll().child(body))
      .child(footer);
  }
}
