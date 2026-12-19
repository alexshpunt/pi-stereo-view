/** Route mode, not the presence of the host API, selects compatibility typography. */
export function composerRoles({ roles, weights }, mode) {
  if (mode === "gui-v2") {
    const body = roles["composer.body"];
    const meta = roles["composer.meta"];
    return { body, input: body, meta, answerMeta: meta, section: roles["composer.section"],
      shell: roles["composer.shell"], code: roles["code.block"] };
  }
  const body = roles["legacy.pasteBody"];
  return {
    body,
    input: roles[mode === "gui-v1" ? "legacy.pasteRpcBody" : "legacy.pasteBody"],
    shell: roles[mode === "gui-v1" ? "legacy.pasteRpcShell" : "legacy.pasteShell"],
    meta: roles["legacy.pasteMeta"],
    answerMeta: roles["legacy.pasteAnswerMeta"],
    section: { ...body, weight: weights.label },
    code: roles["legacy.pasteShell"],
  };
}

export function detachedAnswerRoles(snapshot, mode) {
  if (mode === "gui-v2") return composerRoles(snapshot, mode);
  const { roles } = snapshot;
  return { body: roles["legacy.answerBody"], meta: roles["legacy.answerMeta"], code: roles["legacy.pasteRpcShell"] };
}

export function textRole(element, role) {
  const styled = element.font_family(role.family).text_size(role.sizeDip).font_weight(role.weight);
  return role.lineHeight === null ? styled : styled.line_height(role.lineHeight);
}
