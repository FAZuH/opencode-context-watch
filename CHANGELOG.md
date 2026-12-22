## [1.0.9](https://github.com/FAZuH/opencode-context-watch/compare/v1.0.8...v1.0.9) (2026-12-22)


### Features

* **plugin:** time idle compaction from the last request, like warming ([ec4f846](https://github.com/FAZuH/opencode-context-watch/commit/ec4f846d1247c52c14ce43f3b78516fa911b975c))

## [1.0.8](https://github.com/FAZuH/opencode-context-watch/compare/v1.0.7...v1.0.8) (2026-12-22)


### Features

* **plugin:** add compact model override for compact_context ([88ea3d8](https://github.com/FAZuH/opencode-context-watch/commit/88ea3d8e78eb10be0de096ee7d6aabdb43f5a709))
* **plugin:** auto-compact idle sessions after timeout ([0058975](https://github.com/FAZuH/opencode-context-watch/commit/00589757000fbf569d557d663c38c8a8f7fba572))
* **plugin:** compact_context takes no input and posts continue ([5b0ee30](https://github.com/FAZuH/opencode-context-watch/commit/5b0ee30d2cd79ea3e6d450e8ec4a718e23c4f7dd))
* **plugin:** expose the idle compaction countdown over RPC ([c6a254a](https://github.com/FAZuH/opencode-context-watch/commit/c6a254a022ccab05f6b575296df0e0bfb41d3b1a))
* **plugin:** store Context Watch settings in XDG state and expose RPC ([c7af4fb](https://github.com/FAZuH/opencode-context-watch/commit/c7af4fb9fe2cc9a4d79f900e983af5140e263d4b))


### Bug Fixes

* **plugin:** long idle timeouts no longer overflow the timer ([7e876be](https://github.com/FAZuH/opencode-context-watch/commit/7e876bed7134fee829d63363b07c34fe80c6db14))
* **plugin:** make idle compaction event-driven and gate subagents ([f0f2fe1](https://github.com/FAZuH/opencode-context-watch/commit/f0f2fe11988576e823e6aae278e287625baffcbb))

## [1.0.7](https://github.com/FAZuH/opencode-context-watch/compare/v1.0.6...v1.0.7) (2026-11-20)


### Features

* **plugin:** add single-call compact_context tool ([81c284d](https://github.com/FAZuH/opencode-context-watch/commit/81c284d33daae33ac11b4b6d1dc6cad2d983c93f))

## [1.0.6](https://github.com/FAZuH/opencode-context-watch/compare/v1.0.5...v1.0.6) (2026-11-17)


### Bug Fixes

* **config:** make the compaction warning an explicit two-step instruction ([7cf2409](https://github.com/FAZuH/opencode-context-watch/commit/7cf2409f5107fe7dbf8f1d2643134276c7c11f7d))

## [1.0.5](https://github.com/FAZuH/opencode-context-watch/compare/v1.0.4...v1.0.5) (2026-11-10)


### Bug Fixes

* **plugin:** tell the model to compact immediately ([54be126](https://github.com/FAZuH/opencode-context-watch/commit/54be126040afa2cd96940080f97f66d744a53c7e))

## [1.0.4](https://github.com/FAZuH/opencode-context-watch/compare/v1.0.3...v1.0.4) (2026-11-10)


### Bug Fixes

* **plugin:** narrow the status inside Show before formatting ([0fdac9c](https://github.com/FAZuH/opencode-context-watch/commit/0fdac9ccbda42252e35167de00fa6157e2f431c6))
* **plugin:** type the Show accessor ([b86a022](https://github.com/FAZuH/opencode-context-watch/commit/b86a0226701377d522587c7a9707ae0b42ec1108))

## [1.0.3](https://github.com/FAZuH/opencode-context-watch/compare/v1.0.2...v1.0.3) (2026-11-10)


### Bug Fixes

* **plugin:** declare the TUI runtime dependencies ([fa3cdde](https://github.com/FAZuH/opencode-context-watch/commit/fa3cdded45079f12b5cef358d608b31265ab71c2))

