// OpenCode 2.6.x TUI has no public session-targeted draft-append API.
// Only write to the same visible OpenCode prompt renderable captured on press.
// Terminal focus may disappear when the user dictates from another app.
function composer(root) {
  const stack = root ? [root] : []
  let match
  while (stack.length) {
    const node = stack.pop()
    if (node.isDestroyed || node.visible === false) continue
    // OpenCode adds its prompt-specific clipboard adapter directly to the textarea.
    if (Object.hasOwn(node, "getClipboardText") && typeof node.getClipboardText === "function" &&
        typeof node.insertText === "function" && typeof node.gotoBufferEnd === "function") {
      if (match) return
      match = node
    }
    if (typeof node.getChildren === "function") stack.push(...node.getChildren())
  }
  return match
}

function target(context) {
  const route = context.ui.router.current()
  let routeKey
  if (route?.type === "session" && route.sessionID) {
    routeKey = `session:${route.sessionID}`
  } else if (route?.type === "home") {
    const location = route.location ?? context.data?.location?.default?.() ?? context.location
    routeKey = `home:${JSON.stringify([location?.directory, location?.workspaceID])}`
  } else {
    return
  }
  const input = composer(context.renderer.root)
  if (!input) return
  return { routeKey, input }
}

function removeAppend(context, append) {
  const { input, routeKey, before, suffix, start, end, changed } = append
  const current = target(context)
  if (current?.routeKey !== routeKey || current.input !== input || input.plainText !== before + suffix || changed()) {
    return false
  }
  // OpenTUI offsets are display cells, not JS string indexes. Validate both
  // boundaries in the buffer before selecting or deleting anything.
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end ||
      typeof input.getTextRange !== "function" || typeof input.getSelection !== "function" ||
      typeof input.setSelection !== "function" || typeof input.getSelectedText !== "function" ||
      typeof input.deleteSelection !== "function" || typeof input.clearSelection !== "function" ||
      input.getSelection() || input.getTextRange(0, start) !== before || input.getTextRange(start, end) !== suffix) {
    return false
  }
  input.setSelection(start, end)
  try {
    const selection = input.getSelection()
    return selection?.start === start && selection.end === end &&
      input.getSelectedText() === suffix && input.deleteSelection() && input.plainText === before
  } finally {
    input.clearSelection()
  }
}

export function createDelivery(context, notify) {
  const pending = new Map()
  let latestAppend
  const clearAppend = () => {
    latestAppend?.detach()
    latestAppend = undefined
  }
  const receive = (event) => {
    if (!event || !Number.isSafeInteger(event.id)) return
    if (event.type === "down") {
      if (pending.size >= 8) pending.delete(pending.keys().next().value)
      pending.set(event.id, target(context))
    } else if (event.type === "cancelled" && event.id > 0) {
      pending.delete(event.id)
      let outcome = "Dictation cancelled"
      let variant = "info"
      if (latestAppend?.id === event.id) {
        const append = latestAppend
        clearAppend()
        let removed = false
        try { removed = removeAppend(context, append) } catch { /* Leave the draft alone if the buffer is unavailable. */ }
        outcome = removed ? "Dictation cancelled — text removed from draft" : "Dictation cancelled — draft left unchanged"
        if (!removed) variant = "warning"
      }
      notify(`OpenCode Voice: ${outcome}`, variant)
      return outcome
    } else if (event.type === "error") {
      pending.delete(event.id)
      if (event.text) notify(`OpenCode Voice: ${event.text}`)
    } else if (event.type === "text") {
      // Absent includes cancelled IDs and duplicates; do not deliver stale text.
      if (!pending.has(event.id)) return
      const start = pending.get(event.id)
      pending.delete(event.id)
      const text = typeof event.text === "string" ? event.text.trim() : ""
      if (!text) return "No speech recognized"
      const current = target(context)
      if (!start) {
        notify("OpenCode Voice: open a new chat or an existing session with its prompt visible before recording.")
        return "Text recognized, but no composer was available"
      }
      if (current?.routeKey !== start.routeKey || current.input !== start.input) {
        notify("OpenCode Voice: draft changed; transcription was not inserted.")
        return "Text recognized, but the draft changed"
      }
      const input = current.input
      input.clearSelection?.()
      input.gotoBufferEnd()
      const before = input.plainText
      const suffix = (before && !/\s$/.test(before) ? " " : "") + text
      const offset = input.cursorOffset
      clearAppend()
      // The pinned OpenTUI emits one line-info-change for our own insertion.
      // Any later edit (including the prompt clear on submit) invalidates removal
      // even if the same text reappears. Notifications can be asynchronous.
      let changes = 0
      const onChange = () => { changes++ }
      const canWatch = typeof input.on === "function" && typeof input.off === "function"
      if (canWatch) input.on("line-info-change", onChange)
      latestAppend = {
        id: event.id, routeKey: current.routeKey, input, before, suffix, start: offset,
        changed: () => !canWatch || changes > 1,
        detach: () => { if (canWatch) input.off("line-info-change", onChange) },
      }
      input.insertText(suffix)
      latestAppend.end = input.cursorOffset
      return "Text inserted in draft"
    }
  }
  return Object.assign(receive, { dispose: clearAppend })
}
