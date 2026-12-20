import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createLease, observeTerminalFocus } from "./arbitration.js"

function fixture(t) {
  const preferred = join(tmpdir(), "opencode")
  const directory = mkdtempSync(join(existsSync(preferred) ? preferred : tmpdir(), "voice-election-test-"))
  const leases = []
  t.after(() => {
    for (const lease of leases) lease.close()
    rmSync(directory, { recursive: true })
  })
  const live = new Set([10, 20, 30])
  let time = Date.now()
  return {
    directory, live,
    advance: (ms) => { time += ms },
    lease(pid, order, retire) {
      const lease = createLease({
        directory, pid, started: String(order).padStart(19, "0"),
        now: () => time, alive: (other) => live.has(other),
      }, retire)
      lease.renew()
      leases.push(lease)
      return lease
    },
  }
}

test("process start order, not registration order, determines ownership and fallback", (t) => {
  const f = fixture(t)
  const latest = f.lease(20, 200)
  const first = f.lease(10, 100)
  assert.equal(first.owns(), false)
  assert.equal(latest.owns(), true)
  latest.close()
  assert.equal(first.owns(), true)
})

test("dead process and expired lease do not block fallback; expired process can renew", (t) => {
  const f = fixture(t)
  const first = f.lease(10, 100)
  const latest = f.lease(20, 200)
  f.advance(5100)
  assert.equal(first.renew(), false)
  assert.equal(first.owns(), true)
  assert.equal(latest.renew(), false)
  assert.equal(first.owns(), false)
  f.live.delete(20)
  assert.equal(first.owns(), true)
  assert.equal(readdirSync(f.directory).length, 1)
})

test("same-process reload retires old owner and old cleanup cannot delete the replacement", (t) => {
  const f = fixture(t)
  let retired = 0
  const first = f.lease(10, 100)
  const old = f.lease(20, 200, () => { retired++ })
  const replacement = f.lease(20, 200)
  assert.equal(retired, 1)
  old.close()
  assert.equal(old.owns(), false)
  assert.equal(first.owns(), false)
  assert.equal(replacement.owns(), true)
  replacement.close()
  assert.equal(first.owns(), true)
})

test("equal process timestamps have a single stable winner", (t) => {
  const f = fixture(t)
  const a = f.lease(10, 100)
  const b = f.lease(20, 100)
  assert.equal(a.owns(), false)
  assert.equal(b.owns(), true)
  f.advance(1000)
  a.renew()
  assert.equal(b.owns(), true)
})

test("terminal focus takes precedence over startup, blur and editor focus do not transfer it", (t) => {
  const f = fixture(t)
  const a = f.lease(10, 100)
  const b = f.lease(20, 200)
  const rendererA = new EventEmitter()
  const rendererB = new EventEmitter()
  const offA = observeTerminalFocus(rendererA, () => a.focus())
  const offB = observeTerminalFocus(rendererB, () => b.focus())
  t.after(() => { offA(); offB() })
  assert.equal(b.owns(), true)
  rendererA.emit("focus")
  assert.equal(a.owns(), true)
  rendererA.emit("blur")
  rendererB.emit("focused_renderable")
  assert.equal(a.owns(), true)
  const background = f.lease(30, 300)
  assert.equal(background.owns(), false)
  assert.equal(a.owns(), true)
  rendererB.emit("focus")
  a.renew()
  assert.equal(b.owns(), true)
  assert.equal(a.owns(), false)
  b.close()
  assert.equal(a.owns(), true)
  offA()
  assert.equal(rendererA.listenerCount("focus"), 0)
})

test("a missed A-B-A focus change fences old worker results even after B closes", (t) => {
  const f = fixture(t)
  const a = f.lease(10, 100)
  const b = f.lease(20, 200)
  a.focus()
  const before = a.election()
  b.focus()
  a.focus()
  a.focus()
  b.close()
  const after = a.election()
  assert.equal(before.owns, true)
  assert.equal(after.owns, true)
  assert.ok(after.competitor > (before.competitor ?? ""))
})

test("reload inherits last terminal focus without treating reload as a new focus event", (t) => {
  const f = fixture(t)
  const a = f.lease(10, 100)
  a.focus()
  const b = f.lease(20, 200)
  const replacement = f.lease(10, 100)
  assert.equal(a.owns(), false)
  assert.equal(replacement.owns(), true)
  b.focus()
  assert.equal(b.owns(), true)
  f.lease(10, 100)
  assert.equal(b.owns(), true)
})
