import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { createDelivery } from "./delivery.js"

function fixture() {
  const inserted = []
  const warnings = []
  const route = { type: "session", sessionID: "one" }
  // Model opaque offsets rather than letting tests accidentally depend on
  // JS string indexes. Native OpenTUI display-cell offsets are checked separately.
  const input = Object.assign(new EventEmitter(), {
    plainText: "draft",
    cursorOffset: 0,
    selection: null,
    gotoBufferEnd() { this.cursorOffset = Buffer.byteLength(this.plainText) },
    getClipboardText() {},
    insertText(value) {
      inserted.push(value)
      this.plainText += value
      this.gotoBufferEnd()
      this.emit("line-info-change")
    },
    getTextRange(start, end) { return Buffer.from(this.plainText).subarray(start, end).toString() },
    setSelection(start, end) { this.selection = { start, end } },
    getSelection() { return this.selection },
    getSelectedText() { return this.getTextRange(this.selection.start, this.selection.end) },
    clearSelection() { this.selection = null },
    deleteSelection() {
      assert.equal(this.selection.end, Buffer.byteLength(this.plainText))
      this.plainText = this.getTextRange(0, this.selection.start)
      this.emit("line-info-change")
      return true
    },
    submit: () => assert.fail("dictation must not submit"),
  })
  const children = [input]
  const renderer = { currentFocusedRenderable: input, root: { getChildren: () => children } }
  const context = { ui: { router: { current: () => route } }, renderer }
  return { route, renderer, children, input, inserted, warnings, receive: createDelivery(context, (value) => warnings.push(value)) }
}

test("appends once to the same draft without submitting", () => {
  const { receive, inserted } = fixture()
  receive({ type: "down", id: 1 })
  receive({ type: "up", id: 1 })
  receive({ type: "text", id: 1, text: " перевір це " })
  receive({ type: "text", id: 1, text: "duplicate" })
  assert.deepEqual(inserted, [" перевір це"])
})

test("never inserts into a different session or renderable", () => {
  const { receive, inserted, warnings, route, children, input } = fixture()
  receive({ type: "down", id: 1 })
  route.sessionID = "other"
  receive({ type: "text", id: 1, text: "wrong session" })
  receive({ type: "down", id: 2 })
  children[0] = { ...input }
  receive({ type: "text", id: 2, text: "wrong composer" })
  assert.deepEqual(inserted, [])
  assert.equal(warnings.length, 2)
})

test("the visible draft works when the terminal is not focused", () => {
  const { receive, renderer, inserted, children, input } = fixture()
  renderer.currentFocusedRenderable = null
  children.push({ visible: false, getChildren: () => [{ ...input }] })
  receive({ type: "down", id: 1 })
  receive({ type: "text", id: 1, text: "dictated from another app" })
  assert.deepEqual(inserted, [" dictated from another app"])
})

test("refuses ambiguous visible composers", () => {
  const { receive, children, input, inserted, warnings } = fixture()
  children.push({ ...input })
  receive({ type: "down", id: 1 })
  receive({ type: "text", id: 1, text: "ambiguous" })
  assert.deepEqual(inserted, [])
  assert.equal(warnings.length, 1)
})

test("a newly launched TUI can dictate into the new-chat prompt without creating a session", () => {
  const { receive, route, inserted, warnings } = fixture()
  route.type = "home"
  route.location = { directory: "D:/repo" }
  receive({ type: "down", id: 1 })
  receive({ type: "text", id: 1, text: "new chat draft" })
  assert.deepEqual(inserted, [" new chat draft"])
  assert.deepEqual(warnings, [])
})

test("new-chat dictation cannot follow a workspace or route change", () => {
  const { receive, route, inserted, warnings } = fixture()
  route.type = "home"
  route.location = { directory: "D:/repo", workspaceID: "one" }
  receive({ type: "down", id: 1 })
  route.location.workspaceID = "two"
  receive({ type: "text", id: 1, text: "wrong workspace" })
  receive({ type: "down", id: 2 })
  route.type = "session"
  receive({ type: "text", id: 2, text: "wrong route" })
  assert.deepEqual(inserted, [])
  assert.equal(warnings.length, 2)
})

test("cancellation prevents stale text while an unrelated hold can still deliver", () => {
  const { receive, input, inserted, warnings } = fixture()
  receive({ type: "down", id: 1 })
  receive({ type: "processing", id: 1 })
  receive({ type: "down", id: 2 })
  assert.equal(receive({ type: "cancelled", id: 1 }), "Dictation cancelled")
  receive({ type: "up", id: 2 })
  receive({ type: "text", id: 1, text: "stale" })
  receive({ type: "text", id: 2, text: "keep me" })
  assert.deepEqual(inserted, [" keep me"])
  assert.equal(input.plainText, "draft keep me")
  assert.deepEqual(warnings, ["OpenCode Voice: Dictation cancelled"])
})

test("cancellation after delivery removes only the exact append, including its separator", () => {
  const { receive, input } = fixture()
  const before = "📎 @file Привіт\nCafe\u0301"
  input.plainText = before
  receive({ type: "down", id: 1 })
  receive({ type: "text", id: 1, text: "сім’я\n👩🏽‍💻 🇺🇦" })
  receive({ type: "down", id: 2 })
  assert.match(receive({ type: "cancelled", id: 1 }), /text removed/)
  assert.equal(input.plainText, before)
  assert.equal(input.listenerCount("line-info-change"), 0)
  receive({ type: "text", id: 1, text: "late duplicate" })
  assert.equal(input.plainText, before)
})

test("cancellation after delivery never alters changed, switched, or submitted drafts", () => {
  for (const change of [
    ({ input }) => { input.plainText += " newly typed" },
    ({ route }) => { route.sessionID = "another" },
    ({ children, input }) => { children[0] = { ...input } },
    ({ input }) => { input.plainText = "" },
    ({ input }) => {
      const submitted = input.plainText
      input.plainText = ""
      input.emit("line-info-change")
      input.plainText = submitted
      input.emit("line-info-change")
    },
    ({ input }) => { input.setSelection(0, 3) },
    ({ input }) => { input.getSelectedText = () => "unexpected range" },
  ]) {
    const state = fixture()
    const { receive, input } = state
    receive({ type: "down", id: 1 })
    receive({ type: "text", id: 1, text: "voice" })
    change(state)
    const text = input.plainText
    assert.match(receive({ type: "cancelled", id: 1 }), /draft left unchanged/)
    assert.equal(input.plainText, text)
  }
})
