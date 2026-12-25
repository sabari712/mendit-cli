# Releasing a new version

1. Change the version in `package.json` and in `MENDIT_VERSION` (`src/core/runtime.ts`). They must be the same.
2. Describe the changes in `RELEASE_NOTES.md`. The whole file becomes the text of the release.
3. Run the checks:

```bash
npm run check
```

```bash
npm run test:e2e
```

4. Commit, push, and wait until **CI** is green under [Actions](https://github.com/sabari712/mendit-cli/actions).
5. Push a tag with the version:

```bash
git tag v1.0.1
```

```bash
git push origin v1.0.1
```

The release workflow tests and builds again, then publishes the package. From then on, the install commands in the README download that version.
