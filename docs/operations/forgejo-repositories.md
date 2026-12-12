# Forgejo Repositories And Push Mirrors

The `forgejo/romulus` stack accepts optional `forgejo:repositories` configuration:

```yaml
config:
  forgejo:repositories:
    rfhold/example:
      private: true
      pushMirror:
        url: https://github.com/rfhold/example.git
        branches: [main, "release/*"]
        interval: "1h"
        onPush: true
        username: rfhold
```

Omit `pushMirror` for a standalone repository. Set `interval` to `"0s"` and `onPush` to `true` for push-only sync.
Set `branches: []` to mirror all Git refs. With that filter, Forgejo uses `git push --mirror`.

- Set `FORGEJO_ACCESS_TOKEN` for Forgejo API calls. The token needs access to read, create, and administer the declared repositories.
- Set `GITHUB_TOKEN` on the first apply that creates the shared token stash. Use a PAT with write access to each GitHub destination.
- Create each GitHub destination before its mirror. Forgejo can force-push to that destination.

The first preview lists new Pulumi resources as creates. At apply time, the dynamic provider adopts a matching repository or mirror and creates an absent one.

The shared secret stash holds its first value for subsequent applies. If the stash starts empty, absent mirrors report `awaiting-token` in `pushMirrorStatuses`. To seed an empty stash, replace the stash explicitly with `GITHUB_TOKEN` set.

The provider reports visibility or mirror differences and leaves the live objects intact. Forgejo does not expose an API to edit a push mirror in place. For a mirror change, reconcile the live mirror separately before the next apply. The provider cannot verify credentials on an adopted mirror.

For a destination change, configure the new mirror in Forgejo and remove the old one before the next apply.

If you remove a declaration, Pulumi removes the state record and retains the repository or mirror in Forgejo.
