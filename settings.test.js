import assert from "node:assert/strict"
import test from "node:test"
import { createVoiceSettings } from "./settings.js"
import catalog from "./languages.json" with { type: "json" }

function harness(selections = [], persisted, writeError) {
  const dialogs = [], toasts = []
  let writeCount = 0
  const settings = createVoiceSettings({
    storage: {
      store(key, { initial }) {
        assert.equal(key, "settings")
        const state = structuredClone(persisted ?? initial)
        return [state, async (mutate) => {
          if (writeError) throw writeError
          mutate(state)
          writeCount++
        }]
      },
    },
    ui: {
      dialog: { async select(dialog) {
        dialogs.push(dialog)
        const value = selections.shift()
        if (value !== undefined) assert.ok(dialog.options.some((option) => option.value === value))
        return value
      } },
      toast: { show: (toast) => toasts.push(toast) },
    },
  })
  return { ...settings, dialogs, toasts, writes: () => writeCount }
}

test("loads defaults and falls back safely for invalid stored values", () => {
  const defaults = { button: "back", languages: ["uk", "ru", "en"] }
  assert.deepEqual(harness().read(), defaults)
  for (const languages of [[], ["xx"], ["en", "en"], [["en"]], "uk,ru,en"]) {
    assert.deepEqual(harness([], { button: "left", languages }).read(), defaults)
  }
  assert.deepEqual(harness([], { button: "middle", languages: ["en", "uk"] }).read(), {
    button: "middle", languages: ["en", "uk"],
  })
  assert.deepEqual(harness([], { button: "back", languages: catalog }).read().languages, catalog)
})

test("saves a button choice, leaving the startup snapshot and languages unchanged", async () => {
  const settings = harness(["button", "forward"], { button: "back", languages: ["ru"] })
  const active = settings.read()
  await settings.open()
  assert.deepEqual(settings.dialogs[1].options.map(({ value }) => value), ["back", "forward", "middle"])
  assert.deepEqual(settings.read(), { button: "forward", languages: ["ru"] })
  assert.deepEqual(active, { button: "back", languages: ["ru"] })
  assert.equal(settings.writes(), 1)
  assert.match(settings.toasts[0].message, /Restart OpenCode/)
})

test("lists the whole named catalog, shows default priority, and searches by name or code", async () => {
  const settings = harness(["languages"])
  await settings.open()
  const picker = settings.dialogs[1]
  const languages = picker.options.slice(1)
  assert.deepEqual(new Set(languages.map(({ value }) => value)), new Set(catalog))
  assert.deepEqual(languages.slice(0, 3).map(({ title, footer }) => [title, footer]), [
    ["Ukrainian", "On · #1"], ["Russian", "On · #2"], ["English", "On · #3"],
  ])
  assert.ok(languages.every(({ title, value }) => title.toLowerCase() !== value))
  assert.ok(languages.slice(3).every(({ footer }) => footer === "Off"))
  assert.deepEqual(picker.search("canton", picker.options).map(({ value }) => value), ["yue"])
  assert.deepEqual(picker.search("jw", picker.options).map(({ title }) => title), ["Javanese"])
})

test("toggles languages independently and moves one to a chosen priority", async () => {
  const settings = harness([
    "languages", "yue", "enable", "ja", "enable", "ru", "disable", "yue", "priority", 0, "save",
  ])
  const active = settings.read()
  await settings.open()
  assert.deepEqual(settings.read(), { button: "back", languages: ["yue", "uk", "en", "ja"] })
  assert.deepEqual(active.languages, ["uk", "ru", "en"])
  assert.equal(settings.writes(), 1)
})

test("the last enabled language cannot be disabled", async () => {
  const settings = harness(["languages", "en", "keep", "save"], { button: "back", languages: ["en"] })
  await settings.open()
  assert.deepEqual(settings.dialogs[2].options.map(({ value }) => value), ["keep"])
  assert.deepEqual(settings.read().languages, ["en"])
  assert.equal(settings.writes(), 0)
})

test("cancelling midway does not save a partial language list", async () => {
  const settings = harness(["languages", "en", "disable"])
  await settings.open()
  assert.deepEqual(settings.read().languages, ["uk", "ru", "en"])
  assert.equal(settings.writes(), 0)
  assert.deepEqual(settings.toasts, [])
})

test("a failed write reports an error without claiming the setting was saved", async () => {
  const settings = harness(["button", "middle"], undefined, new Error("locked"))
  await settings.open()
  assert.equal(settings.toasts[0].variant, "error")
  assert.equal(settings.read().button, "back")
})
