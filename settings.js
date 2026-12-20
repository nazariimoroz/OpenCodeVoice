import languageCodes from "./languages.json" with { type: "json" }

const buttons = {
  back: { title: "Mouse Back", description: "Side button" },
  forward: { title: "Mouse Forward", description: "Side button" },
  middle: { title: "Middle mouse button", description: "Wheel click" },
}
const names = new Intl.DisplayNames(["en"], { type: "language" })
const languageLabels = Object.fromEntries(languageCodes.map((code) => [code,
  ({ jw: "Javanese", tl: "Tagalog", yue: "Cantonese" })[code] ?? names.of(code),
]))
const alphabetic = [...languageCodes].sort((a, b) => languageLabels[a].localeCompare(languageLabels[b], "en"))
const defaults = { button: "back", languages: ["uk", "ru", "en"] }
const isChoice = (labels, value) => typeof value === "string" && Object.hasOwn(labels, value)

export const buttonLabel = (button) => buttons[button].title

async function chooseLanguages(dialog, saved) {
  const enabled = [...saved]
  let current = "save"
  while (true) {
    const options = [
      ...enabled.map((code, index) => ({
        title: languageLabels[code], value: code, description: code, footer: `On · #${index + 1}`,
      })),
      ...alphabetic.filter((code) => !enabled.includes(code)).map((code) => ({
        title: languageLabels[code], value: code, description: code, footer: "Off",
      })),
    ]
    const code = await dialog.select({
      title: `Dictation languages · ${enabled.length} enabled`,
      placeholder: "Search by language name or code",
      current,
      options: [{ title: "Save language settings", value: "save", footer: "After restart" }, ...options],
      search: (query, choices) => {
        const needle = query.trim().toLowerCase()
        return needle
          ? choices.filter((item) => item.title.toLowerCase().includes(needle) || item.description === needle)
          : choices
      },
    })
    if (code === undefined) return
    if (code === "save") return enabled
    current = code

    const index = enabled.indexOf(code)
    const action = await dialog.select({
      title: languageLabels[code],
      options: index < 0
        ? [{ title: "Enable language", description: `Add as priority #${enabled.length + 1}`, value: "enable" }]
        : enabled.length === 1
          ? [{ title: "Keep enabled", description: "At least one language is required", value: "keep" }]
          : [
              { title: "Change priority", description: `Currently #${index + 1}`, value: "priority" },
              { title: "Disable language", value: "disable" },
            ],
    })
    if (action === "enable") enabled.push(code)
    if (action === "disable") enabled.splice(index, 1)
    if (action === "priority") {
      const position = await dialog.select({
        title: `Move ${languageLabels[code]} to…`,
        current: index,
        options: enabled.map((other, rank) => ({
          title: `Priority #${rank + 1}`,
          description: rank === index ? "Current position" : `${rank < index ? "Before" : "After"} ${languageLabels[other]}`,
          value: rank,
        })),
      })
      if (position !== undefined && position !== index) {
        enabled.splice(index, 1)
        enabled.splice(position, 0, code)
      }
    }
  }
}

export function createVoiceSettings(context) {
  const [stored, save] = context.storage.store("settings", { initial: defaults })
  const read = () => {
    const button = stored.button
    const languages = Array.isArray(stored.languages) ? [...stored.languages] : []
    return {
      button: isChoice(buttons, button) ? button : defaults.button,
      languages: languages.length >= 1 && languages.length <= languageCodes.length &&
        new Set(languages).size === languages.length && languages.every((code) => isChoice(languageLabels, code))
        ? languages : [...defaults.languages],
    }
  }

  const { dialog, toast } = context.ui
  let editing = false
  async function open() {
    if (editing) return
    editing = true
    try {
      const current = read()
      const field = await dialog.select({
        title: "Voice settings · applies after restart",
        options: [
          { title: "Hold to dictate", description: buttonLabel(current.button), value: "button" },
          {
            title: "Dictation languages",
            description: current.languages.length <= 3
              ? current.languages.map((code) => languageLabels[code]).join(" → ")
              : `${current.languages.length} enabled · first: ${languageLabels[current.languages[0]]}`,
            value: "languages",
          },
        ],
      })
      if (field === "button") {
        const button = await dialog.select({
          title: "Hold to dictate",
          options: Object.entries(buttons).map(([value, label]) => ({ value, ...label })),
          current: current.button,
        })
        if (button === undefined || button === current.button) return
        await save((draft) => { draft.button = button })
      } else if (field === "languages") {
        const languages = await chooseLanguages(dialog, current.languages)
        if (!languages || languages.join(",") === current.languages.join(",")) return
        await save((draft) => { draft.languages = languages })
      } else return
      toast.show({ variant: "success", message: "Voice settings saved. Restart OpenCode to apply them." })
    } catch {
      toast.show({ variant: "error", message: "Could not update voice settings. Try again." })
    } finally {
      editing = false
    }
  }

  return { read, open }
}
