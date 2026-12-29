export function requireImmutableImage(image: string): string {
  if (!/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("image must be an immutable sha256 digest reference");
  }
  return image;
}

export function validateHttpsBase(value: string, name: string): string {
  const normalized = value.replace(/\/$/, "");
  const url = new URL(normalized);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${name} must be an HTTPS URL without credentials, query, or fragment`);
  }
  return normalized;
}
