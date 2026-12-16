# R7.1 chat, character and world catalog core

The Node server runs a local Rust WebAssembly module. No browser extension, database, new service, Rust installation or data migration is required. The module has no host imports. Node still owns paths, permissions, JSONL files, metadata, responses, integrity checks, backups and all writes. The public synchronous `getChatData` and cumulative `getChatInfo` matcher remain available.

Set `SILLYTAVERN_CHAT_ENGINE` in the server environment before starting Node.

| Value | Behavior |
| --- | --- |
| `auto` (default) | Try Rust for chat indexes, built-in searches, chat previews, PNG metadata and world lists from 64 KiB to 8 MiB per file. |
| `js` | Keep the HTTP cache, index and single-pass search with JS readers only. |
| `rust` | Try Rust even for small files, subject to the size limit and compatibility checks. |
| `legacy` | Use the previous chat reader and cumulative matcher, PNG and world readers, character cache keys and queued cache writes. |

HTTP chat reads check the current file bytes with SHA-256 before reusing any response. The Node process retains at most 32 paths and 24 MiB of response and index buffers. Restarting drops this cache. Rust checks canonical object records and indexes their byte offsets. Uncertain rows go through JS. A save keeps the JSONL file and backup format and precomputes a new immutable response. The index reuses unchanged leading and trailing messages. The full JSONL is still written atomically.

Ordinary clients receive a JSON array. On eligible automatic startup restores, `X-ST-Chat-Window: tail-v1` requests a single NDJSON response for more than 60 messages. Its first line contains the count, header and latest 30 messages. Subsequent arrays begin with a one-based position and carry up to 512 older messages. The browser publishes the full array only after validating every frame. A broken stream triggers one ordinary read. Progressive history must already be enabled. Custom formatting hooks, third-party extensions outside the compatibility list and full-history requirements retain normal loading.

An indexed response carries `X-ST-Chat-Revision`. The active chat returns that header on save and queues writes in order. With integrity checking enabled, a changed or removed file triggers the existing conflict prompt. Explicit force and older clients retain their original behavior. The check and atomic replacement are synchronous in a single server process. Independent processes writing the same directory require external coordination.

Search only examines message text, allows terms to be satisfied by different messages, and keeps filenames separate. Previews count physical lines and let Node decode the header and final message. Bare CR, unsupported search text and noncanonical records fall back to JS. A missing, incompatible or damaged module also falls back to JS. The shipped checksum detects accidental mismatches and cannot authenticate a distribution.

PNG parsing verifies chunk checksums before IEND and selects the first `ccv3` ahead of the first `chara`. The synchronous `read()` and all card writes keep the original parser. Concurrent cache misses for one revision share the same read and cache write. Cache keys include the path, device, inode, size, mtime and ctime. The disk cache is disposable and will refill after switching between legacy and the new modes. Filesystems that conceal changes to every one of these fields can still require clearing the character cache.

The world list decodes the original top-level `name` and `extensions` values with JS. Full reads, writes, keyword evaluation, prompt ordering and plugin events use their existing paths. The module holds one scratch buffer with a 32 MiB Wasm memory ceiling. Concurrent chat snapshot reads have a 16 MiB budget and excess scans use streams.

To rebuild from the server root with Rust and Node installed, run the following commands. Both the module and its checksum belong in `src/` so the Android server archive and the web server use the same files. No build runs during application startup.

```sh
rustup target add wasm32-unknown-unknown
cargo test --locked --manifest-path tools/chat-core/Cargo.toml
node tools/chat-core/build.mjs
node --test tests/chat-engine.test.mjs tests/chat-compat.test.mjs tests/chat-index.test.mjs tests/startup-chat.test.mjs tests/catalog-core.test.mjs
```

For a regression check, repeat the last command with `SILLYTAVERN_CHAT_ENGINE` set to each value above. The direct module tests also check the compiled binary in JS mode.
