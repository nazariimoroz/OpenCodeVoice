import { spawn } from "node:child_process"
import { existsSync, watch } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createSignal, Show } from "solid-js"
import { createLease, observeTerminalFocus, windowsIdentity } from "./arbitration.js"
import { brokerEndpoint, connectBroker, workerProcess } from "./broker.js"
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
    let trigger = buttonLabel(button)
    let sharedStatus = "Starting"
    let owning = false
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
    let disposed = false
    let lease
    let timer
    let watcher
    let wake
    let pendingFocus = false
    let disconnect
    let competitor
    let recording
    const transcribing = new Set()
    let receive = createDelivery(context, notify)

    function clearActivity() {
      recording = undefined
      transcribing.clear()
      receive.dispose()
      // Replacing the receiver also discards its pending draft routes.
      receive = createDelivery(context, notify)
      setActivity(undefined)
    }

    function checkOwner() {
      if (disposed) return false
      try {
        const election = lease.election()
        if (election.owns) {
          if (!owning || election.competitor !== competitor) {
            clearActivity()
            status = sharedStatus
          }
          owning = true
          competitor = election.competitor
          return election
        }
        status = "Waiting — another OpenCode TUI owns the mouse button"
      } catch {
        status = "Mouse ownership unavailable"
      }
      if (owning) clearActivity()
      owning = false
      return false
    }

    const startWorker = workerProcess(() => spawn(
      python, ["-u", "worker.py", "--device", device, "--button", button, "--languages", languages.join(",")], {
        cwd: root,
        env: { ...process.env, HF_HUB_CACHE: join(root, ".models"), DO_NOT_TRACK: "1", HF_HUB_DISABLE_TELEMETRY: "1" },
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    ))

    function onEvent(event, startedWith) {
      if (disposed || !Number.isSafeInteger(event?.id)) return
      if (event.id === 0) {
        if (event.type === "settings") trigger = buttonLabel(event.button)
        if (event.type === "backend") backend = event.text
        if (event.type === "ready") sharedStatus = `Ready — hold ${trigger}`
        if (["starting", "error", "stopped"].includes(event.type)) {
          sharedStatus = event.text
          clearActivity()
        }
        const owner = checkOwner()
        if (owner && ["ready", "starting", "error", "stopped"].includes(event.type)) {
          status = sharedStatus
          if (event.type === "error") receive(event)
        }
        return
      }
      // A pipe message may already be queued when ownership changes. Recheck
      // locally before even capturing a draft route, and again for the result.
      const owner = checkOwner()
      if (!owner || owner.competitor !== startedWith) return
      if (event.type === "down") {
        status = `${trigger} pressed — capturing`
        recording = event.id
      }
      if (event.type === "processing") {
        status = `${trigger} released — recognizing`
        transcribing.add(event.id)
      }
      if (event.type === "error") status = event.text
      if (["up", "processing", "error", "text", "cancelled"].includes(event.type) && recording === event.id) {
        recording = undefined
      }
      if (["text", "error", "cancelled"].includes(event.type)) transcribing.delete(event.id)
      setActivity(recording === undefined
        ? transcribing.size ? "transcribing" : undefined
        : transcribing.size ? "both" : "recording")
      status = receive(event) ?? status
    }

    function tick() {
      try {
        if (!lease.renew()) clearActivity()
      } catch {
        clearActivity()
        status = "Mouse ownership unavailable"
        return
      }
      checkOwner()
    }

    function onFocus() {
      if (disposed) return
      pendingFocus = true
      if (!lease) return
      try {
        lease.focus()
        pendingFocus = false
        checkOwner()
      } catch {
        clearActivity()
        status = "Could not report terminal focus"
      }
    }
    const stopObserving = observeTerminalFocus(context.renderer, onFocus)

    function dispose() {
      if (disposed) return
      disposed = true
      stopObserving()
      clearInterval(timer)
      clearTimeout(wake)
      watcher?.close()
      disconnect?.()
      clearActivity()
      lease?.close()
      removeIndicator()
    }
    // Return the official Plugin.define cleanup synchronously, including while
    // the Windows identity lookup is in flight.
    windowsIdentity().then((identity) => {
      if (disposed) return
      lease = createLease(identity, dispose)
      try {
        watcher = watch(identity.directory, { persistent: false }, (event, name) => {
          if (disposed || wake || (name && (event !== "rename" || !/\.(focus|lease)$/.test(name)))) return
          wake = setTimeout(() => {
            wake = undefined
            checkOwner()
          }, 10)
        })
        watcher.on("error", () => watcher.close())
      } catch { /* The poll and pre-delivery checks still apply. */ }
      timer = setInterval(tick, 250)
      timer.unref?.()
      if (pendingFocus) onFocus()
      tick()
      disconnect = connectBroker({
        ...brokerEndpoint(identity.directory), lease, button, startWorker, onEvent,
        onDisconnect() {
          backend = "unknown"
          status = sharedStatus = "Reconnecting to OpenCode Voice"
          clearActivity()
        },
      })
    }).catch((error) => {
      if (disposed) return
      status = "Mouse ownership unavailable"
      notify(`OpenCode Voice: ${error.message}`)
    })
    return dispose
  },
})
