# Contributing to Hicortex

Thanks for your interest in contributing! Hicortex is source-available under
the [PolyForm Noncommercial License 1.0.0](LICENSE) — it is not open source in
the OSI sense. Noncommercial use is free; commercial use requires a license
(see [COMMERCIAL.md](COMMERCIAL.md)). Maintained by
[Gamaze](https://hicortex.gamaze.com).

## How to contribute

1. **Open an issue first** for non-trivial changes — describe the problem and
   the proposed approach. We'd rather align on direction before you spend time
   on a PR that might not land.
2. **Fork, branch, build, test, PR.** Standard GitHub workflow.
3. **One concern per PR.** A bug fix or a feature, not both. Easier to review
   and revert.
4. **Match the existing code style.** TypeScript strict mode, no semicolons in
   prose, prefer small focused functions over clever one-liners.

## Development setup

```bash
git clone https://github.com/gamaze-labs/hicortex.git
cd hicortex
```

Requirements:
- Node.js 20+
- An LLM provider (Ollama 9b+ recommended for local dev, or any API key)

## Verification

Build the package before opening a PR:

```bash
cd packages/hicortex && npm install && npm run build
```

The project's test suite runs in the maintainers' CI; it is not part of this
repository.

## What we accept

- **Bug fixes** with a clear reproduction case
- **Documentation improvements** (README, code comments, examples)
- **Test coverage** for existing untested code paths
- **Provider integrations** (new LLM providers in `src/llm.ts`)
- **Performance improvements** with measurements
- **Compatibility fixes** for new Node versions, new MCP clients, etc.

## What we don't accept (without prior discussion)

- **Architectural rewrites** — open an issue first
- **Dependencies on services that aren't free for end users**

## Reporting security issues

See [SECURITY.md](SECURITY.md). Please don't open public issues for
security problems.

## License

By contributing, you agree that your contributions are accepted under the
project's license, the [PolyForm Noncommercial License 1.0.0](LICENSE). For
commercial licensing terms, see [COMMERCIAL.md](COMMERCIAL.md).
