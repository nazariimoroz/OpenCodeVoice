import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createSignal, Show } from "solid-js"
import { createDelivery } from "./delivery.js"
import { buttonLabel, createVoiceSettings } from "./settings.js"

const activityLabels = {
  recording: "Recording…",
  transcribing: "Transcribing…",
  both: "Transcribing + recording…",
}

export default Plugin.define({
  id: "opencode-voise.tui",
  setup(context) {
    if (process.platform !== "win32") return
    const root = fileURLToPath(new URL(".", import.meta.url))
    const python = fileURLToPath(new URL(".venv/Scripts/python.exe", import.meta.url))
    const notify = (message, variant = "warning") => context.ui.toast.show({ message, variant })
    const settings = createVoiceSettings(context)
    // Keep the worker's settings fixed for this run, even if a recording is in progress when saving.
    const { button, languages } = settings.read()
    const trigger = buttonLabel(button)
    let status = "Starting"
    let backend = "unknown"
    const [activity, setActivity] = createSignal()
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "opencode-voise.status",
        title: "Show voice dictation status",
        palette: true,
        slash: { name: "voice-status" },
        run: () => {
          context.ui.toast.show({ message: `OpenCode Voice [${backend}]: ${activityLabels[activity()] ?? status}` })
        },
      }, {
        id: "opencode-voise.settings",
        title: "Configure voice dictation",
        palette: true,
        slash: { name: "voice-settings" },
        run: settings.open,
      }],
    }))
    if (!existsSync(python)) {
      status = "Missing Python environment"
      notify("OpenCode Voice: install the local Python dependencies before dictating.")
      return
    }

    const removeIndicator = context.ui.slot({
      prepend: "prompt.footer.status",
      render: () => jsx(Show, {
        get when() { return activity() },
        get children() {
          return jsx("text", {
            wrapMode: "none",
            truncate: true,
            flexShrink: 1,
            get fg() {
              return activity() === "transcribing"
                ? context.theme.text.feedback.info.base
                : context.theme.text.feedback.warning.base
            },
            get children() { return `Voice: ${activityLabels[activity()] ?? ""}` },
          })
        },
      }),
    })

    const device = ["auto", "cpu", "cuda", "intel"].includes(context.options.device)
      ? context.options.device : "auto"
    const worker = spawn(python, ["-u", "worker.py", "--device", device, "--button", button, "--languages", languages.join(",")], {
      cwd: root,
      env: { ...process.env, HF_HUB_CACHE: join(root, ".models"), DO_NOT_TRACK: "1", HF_HUB_DISABLE_TELEMETRY: "1" },
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    })
    const lines = createInterface({ input: worker.stdout })
    const receive = createDelivery(context, notify)
    let disposed = false
    let stopped = false
    let recording
    const transcribing = new Set()
    const stopIndicator = () => {
      stopped = true
      recording = undefined
      transcribing.clear()
      receive.dispose()
      setActivity(undefined)
    }

    worker.stdin.on("error", () => {})
    worker.on("error", (error) => {
      stopIndicator()
      status = error.message
      if (!disposed) notify(`OpenCode Voice: ${status}`)
    })
    worker.on("exit", (code) => {
      stopIndicator()
      if (code === 0) status = "Worker stopped"
      if (!disposed && code !== 0) notify(`OpenCode Voice stopped (${code ?? "signal"}).`)
    })
    lines.on("line", (line) => {
      let event
      try { event = JSON.parse(line) } catch { return }
      if (disposed || !event || typeof event !== "object") return
      if (event.type === "backend") backend = event.text
      if (event.type === "ready") status = `Ready — hold ${trigger}`
      if (event.type === "down") status = `${trigger} pressed — capturing`
      if (event.type === "processing") status = `${trigger} released — recognizing`
      if (event.type === "error") status = event.text
      if (!stopped && Number.isSafeInteger(event.id)) {
        if (event.type === "error" && event.id === 0) stopIndicator()
        else if (event.id > 0) {
          if (event.type === "down") recording = event.id
          if (["up", "processing", "error", "text", "cancelled"].includes(event.type)) {
            if (recording === event.id) recording = undefined
          }
          if (event.type === "processing") transcribing.add(event.id)
          if (["text", "error", "cancelled"].includes(event.type)) transcribing.delete(event.id)
          setActivity(recording === undefined
            ? transcribing.size ? "transcribing" : undefined
            : transcribing.size ? "both" : "recording")
        }
      }
      status = receive(event) ?? status
    })
    lines.on("close", stopIndicator)
    return () => {
      disposed = true
      removeIndicator()
      lines.close()
      worker.stdin.end()
      worker.kill()
    }
  },
})
