import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"

const active = Symbol.for("opencode-voise.mouse-lease.v1")
const entry = /^(\d{19})-(\d+)-[a-f0-9-]{36}\.lease$/
const focusEntry = /^(\d{19})\.focus$/
const identityEntry = /^\d{19}-(\d+)$/

function remove(path) {
  try { unlinkSync(path) } catch { /* Already gone, or eligible for a later cleanup. */ }
}

export function observeTerminalFocus(renderer, onFocus) {
  // OpenTUI 0.9.18: CSI I is terminal focus, not renderable focus. CSI O
  // deliberately does not clear precedence when switching to another app.
  renderer.on("focus", onFocus)
  return () => renderer.off("focus", onFocus)
}

// Use the TUI process's OS creation time and Windows session, not the plugin's
// setup time or an environment variable inherited from a parent terminal.
export async function windowsIdentity() {
  const { stdout } = await promisify(execFile)(
    join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command",
      `$p = Get-Process -Id ${process.pid} -ErrorAction Stop; '{0:D19}:{1}' -f $p.StartTime.ToUniversalTime().Ticks, $p.SessionId`],
    { windowsHide: true, timeout: 5000 },
  )
  const match = /^(\d{19}):(\d+)$/.exec(stdout.trim())
  if (!match || !process.env.LOCALAPPDATA) throw new Error("Cannot identify the Windows TUI process/session")
  return {
    directory: join(process.env.LOCALAPPDATA, "OpenCodeVoice", "arbitration-v3", match[2]),
    started: match[1],
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== "ESRCH" }
}

export function createLease({
  directory, started, pid = process.pid, now = Date.now, alive = isAlive, expires = 5000,
}, retire = () => {}) {
  mkdirSync(directory, { recursive: true })
  const identity = `${started}-${pid}`
  const name = `${identity}-${randomUUID()}.lease`
  const path = join(directory, name)
  // The filename contains all election data; publishing the empty file is atomic.
  writeFileSync(path, "", { flag: "wx" })
  let closed = false
  const previous = globalThis[active]?.get(directory)?.get(pid)
  const registry = globalThis[active] ??= new Map()
  if (!registry.has(directory)) registry.set(directory, new Map())
  const members = registry.get(directory)
  function focusHistory(names) {
    const newest = new Map()
    const obsolete = []
    let changed = false
    for (const file of names.filter((file) => focusEntry.test(file)).sort().reverse()) {
      const location = join(directory, file)
      let owner
      try { owner = readFileSync(location, "utf8") } catch (error) {
        if (error.code === "ENOENT") { changed = true; continue }
        throw error
      }
      if (!identityEntry.test(owner) || newest.has(owner)) obsolete.push(location)
      else newest.set(owner, file)
    }
    return { newest, obsolete, changed }
  }

  const lease = {
    name,
    renew() {
      if (closed) return
      const current = now()
      const fresh = current - statSync(path).mtimeMs <= expires
      const stamp = new Date(current)
      utimesSync(path, stamp, stamp)
      return fresh
    },
    focus() {
      if (closed) return
      const temp = join(directory, `${name}.focus-tmp`)
      writeFileSync(temp, identity, { flag: "wx" })
      try {
        for (;;) {
          const last = readdirSync(directory).filter((file) => focusEntry.test(file)).sort().at(-1)
          const next = last ? BigInt(last.slice(0, 19)) + 1n : 1n
          try {
            // Atomically publish the complete record and reserve its exact
            // order even when two processes report focus in the same tick.
            linkSync(temp, join(directory, `${String(next).padStart(19, "0")}.focus`))
            break
          } catch (error) {
            if (error.code !== "EEXIST") throw error
          }
        }
      } finally { remove(temp) }
      const { newest, obsolete } = focusHistory(readdirSync(directory))
      for (const location of obsolete) remove(location)
      // Retain the two most recent distinct owners even after they close: a
      // worker must notice an intervening handoff between its checks.
      for (const [owner, file] of [...newest].slice(2)) {
        if (!alive(Number(identityEntry.exec(owner)[1]))) remove(join(directory, file))
      }
    },
    election() {
      if (closed) return { owns: false }
      const stamp = now()
      let latest
      const eligible = new Map()
      let names, history
      do {
        names = readdirSync(directory)
        history = focusHistory(names)
      } while (history.changed)
      const { newest } = history
      // Consider even a recently closed competitor for fencing prior work.
      for (const candidate of names) {
        const match = entry.exec(candidate)
        if (!match) continue
        const other = join(directory, candidate)
        let modified
        try { modified = statSync(other).mtimeMs } catch (error) {
          if (error.code === "ENOENT") continue
          throw error
        }
        if (!alive(Number(match[2]))) {
          remove(other)
          remove(`${other}.focus-tmp`)
          continue
        }
        // Do not unlink merely expired entries: a suspended process may renew.
        if (stamp - modified > expires) continue
        if (!latest || candidate > latest) latest = candidate
        const owner = `${match[1]}-${match[2]}`
        if (!eligible.has(owner) || candidate > eligible.get(owner)) eligible.set(owner, candidate)
      }
      const focused = [...newest.keys()].find((owner) => eligible.has(owner))
      const winner = focused ? eligible.get(focused) : latest
      const match = winner && entry.exec(winner)
      const winnerIdentity = match && `${match[1]}-${match[2]}`
      const competitor = [...newest].find(([owner]) => owner !== winnerIdentity)?.[1]
      return { owns: name === winner, winner, competitor }
    },
    owns() { return lease.election().owns },
    close() {
      if (closed) return
      closed = true
      if (members.get(pid) === lease) {
        members.delete(pid)
        if (!members.size) registry.delete(directory)
      }
      remove(path)
      remove(`${path}.focus-tmp`)
    },
    replace() {
      try { retire() } finally { lease.close() }
    },
  }
  members.set(pid, lease)
  try { previous?.replace() } catch (error) {
    lease.close()
    throw error
  }
  return lease
}
