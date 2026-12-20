import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { createLease } from "./arbitration.js"
import { brokerEndpoint, connectBroker } from "./broker.js"

async function until(predicate) {
  const end = Date.now() + 3000
  while (!predicate()) {
    assert.ok(Date.now() < end, "timed out waiting for broker")
    await delay(10)
  }
}

test("authenticated TUIs share one warm worker; switching, cancel, and host reconnect", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "voice-broker-"))
  const leases = [], disconnects = []
  t.after(() => {
    for (const disconnect of disconnects) disconnect()
    for (const lease of leases) lease.close()
    rmSync(directory, { recursive: true })
  })
  function makeLease(pid) {
    const lease = createLease({ directory, pid, started: String(pid).padStart(19, "0"), alive: () => true })
    leases.push(lease)
    return lease
  }
  const a = makeLease(1), b = makeLease(2)
  a.focus()
  const endpoint = brokerEndpoint(directory)
  assert.deepEqual(brokerEndpoint(directory), endpoint)
  if (process.platform !== "win32") endpoint.path = join(directory, "pipe")
  let running, starts = 0, stops = 0
  function startWorker(emit) {
    assert.equal(running, undefined, "must have only one worker")
    starts++
    running = emit
    emit({ id: 0, type: "ready" })
    return () => { running = undefined; stops++ }
  }
  function add(lease, button, key = endpoint.key) {
    const events = []
    let disconnected = false
    const close = connectBroker({
      ...endpoint, key, button, lease, startWorker, retry: 20,
      onEvent: (event) => events.push(event),
      onDisconnect: () => { disconnected = true },
    })
    disconnects.push(close)
    return { close, events, disconnected: () => disconnected }
  }
  const A = add(a, "back")
  await until(() => A.events.some((event) => event.type === "ready"))
  const B = add(b, "forward")
  const wrong = add(b, "back", randomBytes(32).toString("hex"))
  await until(() => B.events.some((event) => event.type === "ready"))
  assert.equal(B.events.find((event) => event.type === "settings").button, "back")
  const has = (tui, id, type) => tui.events.some((event) => event.id === id && event.type === type)
  const emit = (id, type) => running({ id, type, text: "private draft text" })

  emit(1, "down")
  await until(() => has(A, 1, "down"))
  b.focus()
  emit(2, "down")
  emit(2, "text")
  emit(2, "cancelled")
  await until(() => has(B, 2, "cancelled"))
  a.focus()
  emit(1, "text")
  emit(2, "text")
  emit(3, "down")
  emit(3, "text")
  await until(() => has(A, 3, "text"))
  assert.equal(has(A, 1, "text"), false)
  assert.equal(has(A, 2, "down"), false)
  assert.equal(B.events.filter((event) => event.id === 2 && event.type === "text").length, 1)
  assert.equal(wrong.events.length, 0)
  assert.equal(starts, 1)
  assert.equal(stops, 0)
  wrong.close()

  a.close()
  A.close()
  await until(() => B.disconnected() && B.events.filter((event) => event.type === "ready").length === 2)
  assert.equal(starts, 2)
  assert.equal(stops, 1)
  assert.equal(B.events.filter((event) => event.type === "settings").at(-1).button, "forward")
  emit(1, "down")
  emit(1, "text")
  await until(() => has(B, 1, "text"))
})

test("simultaneously connecting TUIs elect a single listener and worker", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "voice-broker-race-"))
  const closes = []
  t.after(() => {
    for (const close of closes) close()
    rmSync(directory, { recursive: true })
  })
  const endpoint = brokerEndpoint(directory)
  if (process.platform !== "win32") endpoint.path = join(directory, "pipe")
  let starts = 0
  const ready = new Set()
  for (const pid of [1, 2, 3]) {
    const lease = createLease({ directory, pid, started: String(pid).padStart(19, "0"), alive: () => true })
    closes.push(() => lease.close())
    closes.push(connectBroker({
      ...endpoint, lease, button: "back", retry: 20,
      startWorker(emit) { starts++; emit({ id: 0, type: "ready" }); return () => {} },
      onEvent(event) { if (event.type === "ready") ready.add(pid) },
      onDisconnect() {},
    }))
  }
  await until(() => ready.size === 3)
  assert.equal(starts, 1)
})
