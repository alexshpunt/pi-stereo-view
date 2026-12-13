/** A2's native TextView uses one resolved role set for layout and paint. */
export function markdownTypography(type, _category) {
  const { roles, weights } = type;
  const body = roles["chrome.tab"];
  const title = roles["chrome.title"];
  const code = { ...body, family: roles["code.block"].family };
  return {
    body,
    h1: title,
    h2: title,
    h3: title,
    inlineCode: code,
    blockCode: code,
    strongWeight: weights.strong,
    codeEmphasisWeight: weights.label,
  };
}

export function paintRole(element, role) {
  const styled = element.font_family(role.family).text_size(role.sizeDip).font_weight(role.weight);
  if (role.lineHeight !== null) return styled.line_height(role.lineHeight);
  return role.lineHeightDip === null ? styled : styled.line_height(`${role.lineHeightDip}px`);
}

/** Preserve vertical padding when a control's text grows, without shrinking the existing minimum target. */
export function roleControlHeight(role, minimum, padding) {
  return Math.max(minimum, Math.ceil(role.lineHeightDip) + 2 * padding);
}

// A1 hosts have resolved roles but not A2's per-part TextView API yet.
export function textTypography(view, roles) {
  if (typeof view.typography === "function") return view.typography(roles);
  const styled = paintRole(view, roles.body);
  return typeof styled.unified_typography === "function" ? styled.unified_typography(true) : styled;
}
