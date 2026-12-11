## Summary

<!-- What changes and why. Link the issue if one exists. -->

## Type

- [ ] Bug fix
- [ ] New tool / bridge operation
- [ ] Feature
- [ ] Documentation
- [ ] Refactor (no behavior change)

## Verification

<!-- Paste the commands you ran and their result. -->

```sh
cd packages/mcp-server && npm run typecheck && npm test
cd packages/cli && npm run typecheck && npm test
cd packages/bridge && flutter analyze && flutter test
```

## Checklist

- [ ] Tests cover the new behavior and at least one failure path
- [ ] No silent `catch` blocks (errors are handled or recorded with context)
- [ ] Large results are paginated, never truncated
- [ ] `docs/TOOLS.md` regenerated if a tool name/description/schema changed
- [ ] `docs/BRIDGE_PROTOCOL.md` updated if the wire contract changed
- [ ] No secrets, tokens or personal paths added
- [ ] Conventional commit message, focused diff
