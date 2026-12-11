# Contributing to Hicortex

Hicortex is source available under the
[Hicortex License 1.0](LICENSE) together with the
[Edition and License Key Terms](EDITION-TERMS.md) — use is free within the
limits of the free editions. Maintained by
[Gamaze](https://hicortex.gamaze.com).

**Code contributions are not accepted at the moment.** Anyone may open an
issue on the public repository to report a bug or suggest a feature. Issues
are not a support channel, and there is no promise of a response or of
action.

## How to contribute

> Not in effect yet. The steps below describe how contributions will work
> once the contribution terms exist.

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

The project's test suite is not part of the public repository; the maintainers
run it before every release.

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

Hicortex is licensed under the [Hicortex License 1.0](LICENSE) with the
[Edition and License Key Terms](EDITION-TERMS.md). The license provides that
contributions are governed by the licensor's contribution terms; those terms
do not exist yet, and until they do, contributions are not accepted.
