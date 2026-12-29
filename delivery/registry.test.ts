import { deepEqual, equal, rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyArtifact } from './registry';

const revision = 'a'.repeat(40);
const main = 'refs/heads/main';
const tag = 'refs/tags/v1.2.3';
const repository = 'cr.holdenitdown.net/rfhold/server';
const base = 'https://cr.holdenitdown.net/v2/rfhold/server/';
const key = 'org.opencontainers.image.revision';
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const debType = 'application/vnd.debian.binary-package';
const debBytes = Buffer.from('!<arch>\ndebian-binary   \x00\xff', 'latin1');

class Registry {
    bodies = new Map<string, Buffer>();
    requests: string[] = [];
    response?: () => Response;

    put(kind: 'manifests' | 'blobs', mediaType: string, value: object): { digest: string; size: number; mediaType: string } {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
        const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        this.bodies.set(`${kind}/${digest}`, bytes);
        return { digest, size: bytes.length, mediaType };
    }

    publish(root: { mediaType: string; [key: string]: unknown }, alias = revision): string {
        const { digest } = this.put('manifests', root.mediaType, { schemaVersion: 2, ...root });
        this.bodies.set(`manifests/${alias}`, this.bodies.get(`manifests/${digest}`)!);
        return `${repository}@${digest}`;
    }

    entry(architecture: string, label = revision, actual = architecture, docker = false): {
        digest: string; size: number; mediaType: string; platform: { os: string; architecture: string; variant?: string };
    } {
        const platform = { os: 'linux', architecture, variant: architecture === 'arm64' ? 'v8' : undefined };
        const config = this.put('blobs', docker ? 'application/vnd.docker.container.image.v1+json' : 'application/vnd.oci.image.config.v1+json', {
            ...platform, architecture: actual, config: { Labels: { [key]: label } },
        });
        const mediaType = docker ? 'application/vnd.docker.distribution.manifest.v2+json' : manifestType;
        return { ...this.put('manifests', mediaType, { schemaVersion: 2, mediaType, config, layers: [] }), platform };
    }

    index(manifests: object[], alias = revision, docker = false): string {
        const mediaType = docker ? 'application/vnd.docker.distribution.manifest.list.v2+json' : 'application/vnd.oci.image.index.v1+json';
        return this.publish({ mediaType, manifests }, alias);
    }

    deb(overrides: object = {}): string {
        const root = {
            mediaType: manifestType, artifactType: debType, annotations: { [key]: revision },
            config: this.put('blobs', 'application/vnd.oci.empty.v1+json', {}),
            layers: [this.put('blobs', debType, debBytes)], ...overrides,
        };
        return this.publish(root, 'v1.2.3');
    }
}

function fixture(name: string, run: (registry: Registry) => Promise<void>): void {
    test(name, async () => {
        const registry = new Registry();
        const original = globalThis.fetch;
        const token = process.env.DELIVERY_REGISTRY_TOKEN;
        process.env.DELIVERY_REGISTRY_TOKEN = 'mock-read-token';
        globalThis.fetch = (async (url: string, options: RequestInit) => {
            equal(url.startsWith(base), true);
            equal(options.redirect, 'error');
            equal(options.signal instanceof AbortSignal, true);
            equal(new Headers(options.headers).get('Authorization'), 'Bearer mock-read-token');
            const path = url.slice(base.length);
            registry.requests.push(path);
            if (registry.response) return registry.response();
            const bytes = registry.bodies.get(path);
            return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
        }) as typeof fetch;
        try {
            await run(registry);
        } finally {
            globalThis.fetch = original;
            if (token === undefined) delete process.env.DELIVERY_REGISTRY_TOKEN;
            else process.env.DELIVERY_REGISTRY_TOKEN = token;
        }
    });
}

fixture('accepts only the canonical inline empty config on Debian artifacts', async r => {
    const config = { ...r.put('blobs', 'application/vnd.oci.empty.v1+json', {}), data: 'e30=' };
    await verifyArtifact(r.deb({ config }), revision, tag, 'deb');
    for (const change of [{ data: 'W10=' }, { urls: [] }, { size: 3 }, { digest: `sha256:${'a'.repeat(64)}` }]) {
        await rejects(verifyArtifact(r.deb({ config: { ...config, ...change } }), revision, tag, 'deb'));
    }
});

fixture('checks commit alias, immutable index, both manifests and config blobs', async r => {
    const image = r.index([r.entry('arm64'), r.entry('amd64')]);
    await verifyArtifact(image, revision, main, 'dual');
    deepEqual(r.requests.slice(0, 2), [`manifests/${revision}`, `manifests/${image.split('@')[1]}`]);
    equal(r.requests.length, 6);
});

fixture('uses stable version alias and supports Docker and OCI single-platform indexes', async r => {
    await verifyArtifact(r.index([r.entry('amd64', revision, 'amd64', true)], 'v1.2.3', true), revision, tag, 'amd64');
    await verifyArtifact(r.index([r.entry('arm64')]), revision, main, 'arm64');
    equal(r.requests[0], 'manifests/v1.2.3');
});

fixture('rejects unsafe inputs before fetch', async r => {
    const image = r.index([r.entry('amd64')]);
    for (const name of ['evil.net/server', `${repository}/../private`, `${repository}?a=1`, `${repository}@example.org`]) {
        await rejects(verifyArtifact(image.replace(repository, name), revision, main, 'amd64'));
    }
    await rejects(verifyArtifact(image, 'bad', main, 'amd64'));
    await rejects(verifyArtifact(image, revision, 'refs/tags/v1.02.3', 'amd64'));
    await rejects(verifyArtifact(image, revision, main, 'deb'));
    await rejects(verifyArtifact(image, revision, main, 'amd64', 'file'));
    deepEqual(r.requests, []);
});

fixture('rejects wrong or duplicate platforms, variants, labels and descriptors', async r => {
    const amd = r.entry('amd64');
    await rejects(verifyArtifact(r.index([amd]), revision, main, 'dual'), /platform count/);
    await rejects(verifyArtifact(r.index([amd, amd]), revision, main, 'dual'), /Index platform/);
    await rejects(verifyArtifact(r.index([{ ...amd, platform: { ...amd.platform, variant: 'v3' } }]), revision, main, 'amd64'), /Index platform/);
    await rejects(verifyArtifact(r.index([r.entry('amd64', revision, 'arm64')]), revision, main, 'amd64'), /Config platform/);
    await rejects(verifyArtifact(r.index([r.entry('amd64', 'wrong')]), revision, main, 'amd64'), /revision mismatch/);
    await rejects(verifyArtifact(r.index([{ ...amd, size: amd.size + 1 }]), revision, main, 'amd64'), /size mismatch/);
    await rejects(verifyArtifact(r.index([{ ...amd, digest: '../../etc' }]), revision, main, 'amd64'), /descriptor digest/);
});

fixture('hashes every response independently', async r => {
    const image = r.index([r.entry('amd64')]);
    for (const [path, body] of r.bodies) {
        r.bodies.set(path, Buffer.alloc(body.length));
        await rejects(verifyArtifact(image, revision, main, 'amd64'), /content digest mismatch/);
        r.bodies.set(path, body);
    }
});

fixture('bounds downloads, rejects redirects, inconsistent headers and redacts failures', async r => {
    const image = r.index([r.entry('amd64')]);
    const verify = (): Promise<void> => verifyArtifact(image, revision, main, 'amd64');
    r.response = () => new Response('hidden', { status: 302, headers: { Location: 'https://example.org' } });
    await rejects(verify(), /Registry request failed/);
    r.response = () => new Response(new Uint8Array(1048577));
    await rejects(verify(), /exceeded limit/);
    r.response = () => new Response('hidden', { headers: { 'docker-content-digest': 'bad' } });
    await rejects(verify(), /header mismatch/);
    r.response = () => { throw new Error('mock-read-token'); };
    await rejects(verify(), { message: 'Registry request failed or response exceeded limit' });
    equal(r.requests.length, 4);
});

fixture('saves only verified package bytes to a fresh file', async r => {
    const dir = await mkdtemp(join(tmpdir(), 'registry-test-'));
    const path = join(dir, 'server.deb');
    try {
        const image = r.deb();
        const layer = r.put('blobs', debType, debBytes);
        r.bodies.set(`blobs/${layer.digest}`, Buffer.alloc(layer.size));
        await rejects(verifyArtifact(image, revision, tag, 'deb', path), /digest mismatch/);
        await rejects(readFile(path), { code: 'ENOENT' });
        r.deb();
        await verifyArtifact(image, revision, tag, 'deb');
        await verifyArtifact(image, revision, tag, 'deb', path);
        deepEqual(await readFile(path), debBytes);
        await rejects(verifyArtifact(image, revision, tag, 'deb', path), { code: 'EEXIST' });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

fixture('rejects ambiguous, oversized, mislabeled and malformed package artifacts', async r => {
    const layer = r.put('blobs', debType, debBytes);
    for (const overrides of [
        { annotations: { [key]: 'wrong' } }, { artifactType: 'other' }, { layers: [layer, layer] },
        { layers: [{ ...layer, size: 134217729 }] }, { layers: [{ ...layer, urls: ['https://example.org'] }] },
        { layers: [r.put('blobs', debType, Buffer.from('not a package'))] },
    ]) await rejects(verifyArtifact(r.deb(overrides), revision, tag, 'deb'));
});
