# Streaming: the shape

Three things a route author can't do yet: answer piece by piece, pass on a fetched answer while it
is still arriving, and exchange raw bytes over a room's WebSocket.

## What an author writes

```blood
// 1. Pieces. The answer starts at once; each write waits until the visitor has taken the last.
fn ticks() -> artery.Response fails { artery.BindingError } {
    artery.stream(content_type: "text/plain") { out =>
        for i in 0..10u64 { out.write("tick $i\n")?; out.pause(200)? }
    }?
}

// The same for server-sent events: whole events only, so nothing else can get between them.
artery.events(.{}) { out => out.send(name: "token", data: word)? }?

// 2. A fetched body, read as it arrives..
let answer: artery.Incoming = artery.Fetch.open(req)?      // status and headers are in, the body isn't
while answer.next()? is .Some(piece) { out.write(piece)? }
// ..or handed on unread: the shim joins the two bodies and the module is done.
answer.pass_on()

// 3. Bytes over a WebSocket, inside a Durable Object.
fn on_bytes(room: artery.Durable, socket: artery.Socket, data: [u8]) fails { artery.BindingError }
room.send_bytes(socket, data)?        room.broadcast_bytes(data)?
```

| Service | Operations | Test layer |
|---|---|---|
| `artery.Streams` (new) | `open(status, headers, beat_ms) -> u64`, `write(stream, piece)`, `pause(stream, ms)`, `end(stream) -> Vec<u8>` | `artery.Streams.Memory` + `artery.StreamsControl.pieces() / leave_after(n)` |
| `artery.Fetch` | also `open(req) -> artery.Incoming`, `next(id) -> Option<Vec<u8>>`, `stop(id)`, `rest(id) -> Vec<u8>` | `artery.Fetch.Fake` + `artery.FetchControl.reply_in_pieces(url, res, pieces)` |
| `artery.Sockets` | also `send_bytes(obj, socket, data)` | `artery.Sockets.Memory` + `artery.SocketsControl.sent_bytes(socket)` |

Everything fails with `artery.BindingError`, because a route may declare one failure type. In a
test a streamed route's Response holds the whole body, so `text_body()` reads it as ever.

**Refused at compile time:** streaming from a layer that doesn't need `artery.Streams`; keeping or
copying the writer beyond its block; a bare `write` into an event stream; reading an
`artery.Incoming` after `pass_on`; an `on_bytes` of the wrong shape.

## Two shapes compared

- **A. Push (chosen).** The route runs once, and each write suspends the Blood stack through JSPI,
  as a KV call does. Straight-line code, `?` ends it, other bindings work in the middle. It holds
  one wasm instance for as long as the answer lasts.
- **B. Pull.** The route answers with a state, and the shim calls `next(state)` for each piece on
  whichever instance is free. Nothing is held between pieces. But every loop becomes a state
  machine whose state is encoded to JSON and back for each piece, and an open fetch, which only
  JavaScript can hold, becomes a number in that state.

A is what the language and the shim already do for every wait. Its one cost, the held instance,
disappears where B would have helped most: `pass_on` lets go of the instance before the first
piece, as `serve` does for R2.

## The five questions

1. **What does an open stream hold?** One instance (its memory and its suspended stack), out of
   the pool until the route ends. Other requests take another from the pool or make one. Nothing
   waits in a queue. Isolate memory is the limit. `pass_on` holds no instance.
2. **The visitor leaves.** The body's `cancel()` tells the shim. It stops every fetch the route has
   open, and wakes whatever the route waits on (`write`, `pause`, `next`), which fails with
   `artery.BindingError`; `?` ends the route and the instance goes back. workerd reports a closed
   connection only when something is written to it, so while a route waits on a silent model an
   event stream sends a comment every 15 seconds (`beat_ms`), from the shim, between whole events.
   A plain stream and `pass_on` find out at their next piece.
3. **A slow reader.** `write` returns when the visitor's side has asked for the piece, so one piece
   waits at a time, and `next` isn't called meanwhile, so the fetched body waits in its socket.
4. **A failure after the first piece.** The status has gone. The visitor gets the pieces so far and
   then a broken connection, never a clean end; the reason goes to the Worker's log. An event
   stream that wants to say more catches the failure and sends an event.
5. **Lazy headers.** The current request is a number kept per instance, and an open stream keeps its
   instance to itself, so each stream reads its own request until its run ends. What changes is
   where the shim clears it: when the run ends, not when the Response is returned.
