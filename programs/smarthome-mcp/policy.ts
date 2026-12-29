function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validBindings(bindings: unknown[], clients?: Set<string>): boolean {
  const identities = new Set<string>();
  const required = [
    "sub", "client_id", "grant_id", "app", "version", "environment", "purpose", "expires_at",
  ];
  const fields = new Set([...required, "legacy", "permissions"]);
  for (const binding of bindings) {
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) return false;
    const row = binding as Record<string, unknown>;
    if (
      Object.keys(row).some((field) => !fields.has(field)) ||
      required.some((field) => !nonblank(row[field])) ||
      !nonblank(row.expires_at) ||
      !/^\d{4}-\d\d-\d\d[Tt]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)$/.test(row.expires_at) ||
      !Number.isFinite(Date.parse(row.expires_at)) ||
      (row.legacy !== undefined && typeof row.legacy !== "boolean") ||
      (clients && (row.legacy || !nonblank(row.client_id) || !clients.has(row.client_id)))
    ) return false;
    const key = JSON.stringify([row.sub, row.client_id, row.grant_id]);
    if (identities.has(key)) return false;
    identities.add(key);
    if (row.permissions === undefined) continue;
    if (!Array.isArray(row.permissions) || (row.legacy && row.permissions.length)) return false;
    const actions = new Set<string>();
    for (const permission of row.permissions) {
      if (
        !nonblank(permission?.action) ||
        actions.has(permission.action) ||
        Object.keys(permission).length !== 2 ||
        !Array.isArray(permission.targets) ||
        !permission.targets.length ||
        permission.targets.some((target: unknown) => !nonblank(target) || target.includes("*"))
      ) return false;
      actions.add(permission.action);
    }
  }
  return true;
}

export function validatePolicyJson(value: unknown): string {
  const invalid = new Error(
    "policyJson must be a JSON policy up to 1 MiB with a positive revision and bindings array",
  );
  if (typeof value !== "string" || Buffer.byteLength(value) > 1024 * 1024) {
    throw invalid;
  }
  let policy;
  try {
    policy = JSON.parse(value);
  } catch {
    // Parser diagnostics can include the secret input.
    throw invalid;
  }
  if (
    !Number.isSafeInteger(policy?.revision) ||
    policy.revision < 1 ||
    !Array.isArray(policy.bindings) ||
    Object.keys(policy).some((key) => !["revision", "bindings", "scopedClients"].includes(key))
  ) {
    throw invalid;
  }
  let clients: Set<string> | undefined;
  if (policy.scopedClients !== undefined) {
    const ids = policy.scopedClients;
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.some((id) => !nonblank(id) || /[\s*\p{Cc}]/u.test(id))
    ) throw invalid;
    clients = new Set(ids);
    if (clients.size !== ids.length) throw invalid;
  }
  if (!validBindings(policy.bindings, clients)) throw invalid;
  return value;
}

export function requireImmutableImage(image: string): string {
  if (!/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("image must be an immutable sha256 digest reference");
  }
  return image;
}

export function validateWrappingKeyVersions(
  versions: string[],
  activeVersion: string,
): void {
  if (
    versions.length === 0 ||
    new Set(versions).size !== versions.length ||
    !versions.includes(activeVersion) ||
    versions.some((version) => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(version))
  ) {
    throw new Error(
      "mcpOAuthWrappingKeyVersions must be unique DNS labels and contain mcpOAuthActiveWrappingKeyVersion",
    );
  }
}

export function validateHttpsOrigin(value: string, name: string): string {
  const normalized = value.replace(/\/$/, "");
  const url = new URL(normalized);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      `${name} must be an HTTPS origin without credentials, path, query, or fragment`,
    );
  }
  return normalized;
}
