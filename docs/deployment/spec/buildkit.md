# BuildKit Placement And Maintenance

The Pantheon BuildKit builders MUST:

- run the primary amd64 builder on `kubernetes.io/hostname=artemis` with node-local cache path `/var/lib/buildkit-cache/amd64`;
- run the second amd64 builder on `kubernetes.io/hostname=jupiter` with its own cache at `/var/lib/buildkit-cache/amd64-jupiter`;
- run the arm64 builder on `kubernetes.io/hostname=mars` with node-local cache path `/var/lib/buildkit-cache/arm64`; and
- preserve the existing architecture-specific service identities used by clients.

The shared service Task MUST preserve explicit custom addresses and ARM routing. For the standard AMD64 address it selects Jupiter when the first 32 bits of the image repository SHA-256 digest divide evenly by three. If the Jupiter worker probe fails, use Artemis before the build starts. Never replay a failed build automatically on another builder.

Before a K3s restart on Artemis, Jupiter or Mars, operators MUST stop the builder on that node and confirm that no process holds `buildkitd.lock`. Restart the builder only after K3s and the node are ready. Preserve the node-local cache. Limit recovery to a runtime task or process that belongs to the affected BuildKit pod.
