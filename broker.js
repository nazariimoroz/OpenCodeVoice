import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import { join } from "node:path"
import { createInterface } from "node:readline"

const nonce = () => randomBytes(32).toString("hex")
const hex = /^[a-f0-9]{64}$/
const leaseName = /^\d{19}-\d+-[a-f0-9-]{36}\.lease$/
const busyMessage = "Another OpenCode voice worker is active in this Windows session"

export function brokerEndpoint(directory) {
  // LocalAppData's inherited per-user ACL protects this key. Publish a
  // complete key atomically, even when two TUIs start together.
  const file = join(directory, "broker.key")
  let key
  try { key = readFileSync(file, "utf8") } catch (error) {
    if (error.code !== "ENOENT") throw error
    const temp = `${file}.${nonce()}.tmp`
    writeFileSync(temp, nonce(), { flag: "wx", mode: 0o600 })
    try { linkSync(temp, file) } catch (error) {
      if (error.code !== "EEXIST") throw error
    } finally { unlinkSync(temp) }
    key = readFileSync(file, "utf8")
  }
  if (!hex.test(key)) throw new Error("Invalid OpenCode Voice broker key")
  const suffix = createHash("sha256").update(`opencode-voise:${key}`).digest("hex")
  return { path: `\\\\.\\pipe\\opencode-voise-${suffix}`, key }
}

function proof(key, role, server, client, name) {
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify([role, server, client, name])).digest("hex")
}

function matches(expected, actual) {
  return typeof actual === "string" && hex.test(actual) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"))
}

function send(socket, value) {
  if (socket.destroyed) return
  if (socket.writableLength > 1024 * 1024) return socket.destroy()
  socket.write(`${JSON.stringify(value)}\n`)
}

function read(socket, max, receive) {
  let buffer = ""
  socket.setEncoding("utf8")
  socket.on("data", (chunk) => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf("\n")) !== -1) {
      if (end > max) return socket.destroy()
      let value
      try { value = JSON.parse(buffer.slice(0, end)) } catch { return socket.destroy() }
      buffer = buffer.slice(end + 1)
      if (!value || typeof value !== "object") return socket.destroy()
      receive(value)
      if (socket.destroyed) return
    }
    if (buffer.length > max) socket.destroy()
  })
}

function deadline(socket) {
  const timer = setTimeout(() => socket.destroy(), 1500)
  timer.unref?.()
  const clear = () => clearTimeout(timer)
  socket.once("close", clear)
  return clear
}

export function workerProcess(spawn) {
  return (emit, exit) => {
    const worker = spawn()
    const lines = createInterface({ input: worker.stdout })
    worker.stdin.on("error", () => {})
    worker.on("error", (error) => emit({ type: "error", id: 0, text: error.message }))
    let timeout
    worker.once("close", (code) => {
      clearTimeout(timeout)
      lines.close()
      exit(code)
    })
    lines.on("line", (line) => {
      let value
      try { value = JSON.parse(line) } catch { return }
      emit(value)
    })
    return () => {
      lines.close()
      worker.stdin.end()
      timeout = setTimeout(() => worker.kill(), 1000)
      timeout.unref?.()
    }
  }
}

export function connectBroker({
  path, key, lease, button, startWorker, onEvent, onDisconnect, retry = 100,
}) {
  let closed = false
  let client, server, host, reconnect

  function connect() {
    if (closed) return
    const socket = client = createConnection(path)
    socket.unref?.()
    const clear = deadline(socket)
    const challenge = nonce()
    let phase = 0, remote
    let missing = false
    socket.on("error", (error) => { missing = error.code === "ENOENT" || error.code === "ECONNREFUSED" })
    socket.on("close", () => {
      if (closed) return
      if (phase === 2) onDisconnect()
      if (missing && !server) listen()
      reconnect = setTimeout(connect, retry)
      reconnect.unref?.()
    })
    read(socket, 1024 * 1024, (message) => {
      if (phase === 0 && message.kind === "challenge" && hex.test(message.nonce)) {
        remote = message.nonce
        phase = 1
        send(socket, { kind: "hello", nonce: challenge, name: lease.name,
          proof: proof(key, "client", remote, challenge, lease.name) })
      } else if (phase === 1 && message.kind === "auth" &&
        matches(proof(key, "server", remote, challenge, lease.name), message.proof)) {
        phase = 2
        clear()
      } else if (phase === 2 && message.kind === "event") {
        onEvent(message.event, message.competitor)
      } else socket.destroy()
    })
  }

  function listen() {
    const peers = new Map(), sockets = new Set(), captures = new Map(), state = new Map()
    let stopWorker, retryWorker
    let active = true
    function publish(event) {
      if (["starting", "ready", "error", "stopped"].includes(event.type)) {
        for (const kind of ["starting", "ready", "error", "stopped"]) state.delete(kind)
      }
      state.set(event.type, event)
      for (const socket of peers.values()) send(socket, { kind: "event", event })
    }
    function currentOwner() {
      try { return lease.election() } catch { return {} }
    }
    function keepCapture(capture, { winner, competitor }) {
      return capture.winner === winner && capture.competitor === competitor &&
        capture.peer === peers.get(winner)
    }
    function pruneCaptures() {
      if (!captures.size) return
      const current = currentOwner()
      for (const [id, capture] of captures) {
        if (!keepCapture(capture, current)) captures.delete(id)
      }
    }
    function route(event) {
      if (!Number.isSafeInteger(event?.id) || event.id < 0) return
      if (!event.id) {
        if (event.type === "error" && event.text === busyMessage) {
          publish({ type: "starting", id: 0, text: "Waiting for the previous voice worker to exit" })
          return
        }
        if (["ready", "backend", "error"].includes(event.type)) publish(event)
        return
      }
      const current = currentOwner()
      const { winner, competitor } = current
      if (event.type === "down") {
        if (captures.size >= 32) captures.delete(captures.keys().next().value)
        if (peers.has(winner)) captures.set(event.id, { winner, competitor, peer: peers.get(winner) })
      }
      const capture = captures.get(event.id)
      if (!capture) return
      if (!keepCapture(capture, current)) {
        captures.delete(event.id)
        return
      }
      if (event.type === "cancelled" || event.type === "error") captures.delete(event.id)
      send(capture.peer, { kind: "event", event, competitor })
    }
    function warm() {
      if (!active) return
      let busy = false, fatal = false
      try {
        stopWorker = startWorker((event) => {
          if (!active) return
          if (event?.type === "error" && event.id === 0) {
            busy = event.text === busyMessage
            fatal = !busy
          }
          route(event)
        }, (code) => {
          stopWorker = undefined
          captures.clear()
          if (!active) return
          if (busy) {
            retryWorker = setTimeout(warm, retry)
            retryWorker.unref?.()
          } else if (!fatal) {
            publish({ type: "stopped", id: 0, text: `Worker stopped (${code ?? "signal"})` })
          }
        })
      } catch (error) {
        publish({ type: "error", id: 0, text: error.message })
      }
    }
    const candidate = createServer((socket) => {
      sockets.add(socket)
      socket.unref?.()
      const clear = deadline(socket)
      const challenge = nonce()
      let name
      socket.on("error", () => {})
      socket.on("close", () => {
        sockets.delete(socket)
        if (peers.get(name) === socket) peers.delete(name)
        pruneCaptures()
      })
      send(socket, { kind: "challenge", nonce: challenge })
      read(socket, 1024, (message) => {
        if (name || message.kind !== "hello" || !leaseName.test(message.name) || !hex.test(message.nonce) ||
            !matches(proof(key, "client", challenge, message.nonce, message.name), message.proof)) return socket.destroy()
        name = message.name
        clear()
        peers.get(name)?.destroy()
        peers.set(name, socket)
        pruneCaptures()
        send(socket, { kind: "auth", proof: proof(key, "server", challenge, message.nonce, name) })
        for (const event of state.values()) send(socket, { kind: "event", event })
      })
    })
    server = candidate
    host = () => {
      active = false
      clearTimeout(retryWorker)
      stopWorker?.()
      for (const socket of sockets) socket.destroy()
      candidate.close()
    }
    candidate.on("error", () => {
      if (server === candidate) { server = undefined; host = undefined }
    })
    candidate.listen(path, () => {
      if (closed) return candidate.close()
      candidate.unref?.()
      publish({ type: "settings", id: 0, button })
      publish({ type: "starting", id: 0, text: "Starting" })
      warm()
    })
  }
  connect()
  return () => {
    closed = true
    clearTimeout(reconnect)
    client?.destroy()
    host?.()
  }
}
