import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const indexes = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'];
const manifests = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'];
const configs = ['application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json'];
const deb = 'application/vnd.debian.binary-package';
const revisionKey = 'org.opencontainers.image.revision';
const metadataLimit = 1024 * 1024;
const packageLimit = 128 * metadataLimit;

type Fields = Record<string, unknown>;
type Descriptor = { mediaType: string; digest: string; size: number };

function check(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

function fields(value: unknown): Fields {
    check(value && typeof value === 'object' && !Array.isArray(value), 'Invalid registry metadata');
    return value as Fields;
}

function descriptor(value: unknown, types: string[], limit = metadataLimit): Descriptor {
    const { mediaType, digest, size, urls, data } = fields(value);
    check(typeof mediaType === 'string' && types.includes(mediaType), 'Unexpected descriptor media type');
    check(typeof digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(digest), 'Invalid descriptor digest');
    check(typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= limit, 'Invalid descriptor size');
    check(urls === undefined && data === undefined, 'External or embedded descriptor data forbidden');
    return { mediaType, digest, size };
}

async function download(repository: string, path: string, digest: string, size?: number): Promise<Buffer> {
    const token = process.env.DELIVERY_REGISTRY_TOKEN;
    const headers = new Headers({ Accept: path.startsWith('manifests/') ? [...indexes, ...manifests].join(', ') : '*/*' });
    let bytes: Buffer;
    let reported: string | null;
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await fetch(`https://cr.holdenitdown.net/v2/rfhold/${repository}/${path}`, {
        headers, redirect: 'error', signal: AbortSignal.timeout(size && size > metadataLimit ? 120_000 : 30_000),
    }).catch(error => {
        if (token) throw Error(`Registry request failed: ${repository}/${path}`);
        throw error;
    });
    if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error(`Registry request failed: ${repository}/${path} HTTP ${response.status}`);
    }
    reported = response.headers.get('docker-content-digest');
    const buffer = Buffer.alloc(size ?? metadataLimit);
    let length = 0;
    const reader = response.body.getReader();
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.byteLength > buffer.length) {
            await reader.cancel();
            throw new Error('Registry response exceeded limit');
        }
        buffer.set(value, length);
        length += value.byteLength;
    }
    bytes = buffer.subarray(0, length);
    check(size === undefined || size === bytes.length, 'Descriptor size mismatch');
    check(reported === null || reported === digest, 'Registry digest header mismatch');
    check(`sha256:${createHash('sha256').update(bytes).digest('hex')}` === digest, 'Registry content digest mismatch');
    return bytes;
}

function metadata(bytes: Buffer): Fields {
    try {
        return fields(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    } catch {
        throw new Error('Malformed registry metadata');
    }
}

function platform(value: unknown, arch: string): boolean {
    const info = fields(value);
    return info.os === 'linux' && info.architecture === arch &&
        (info.variant === undefined || (arch === 'arm64' && info.variant === 'v8'));
}

async function verifyDeb(repository: string, manifest: Fields, revision: string, destination?: string): Promise<void> {
    check(manifest.mediaType === manifests[0] && manifest.artifactType === deb, 'Expected Debian OCI artifact');
    check(fields(manifest.annotations)[revisionKey] === revision, 'Package revision mismatch');
    check(Array.isArray(manifest.layers) && manifest.layers.length === 1, 'Expected one package layer');
    const layer = descriptor(manifest.layers[0], [deb], packageLimit);
    const { data, ...metadata } = fields(manifest.config);
    const config = descriptor(metadata, ['application/vnd.oci.empty.v1+json']);
    check(config.size === 2 && config.digest === `sha256:${createHash('sha256').update('{}').digest('hex')}`, 'Expected empty OCI config');
    if (data === undefined) await download(repository, `blobs/${config.digest}`, config.digest, config.size);
    else check(data === 'e30=', 'Invalid inline OCI config');
    const bytes = await download(repository, `blobs/${layer.digest}`, layer.digest, layer.size);
    const header = Buffer.from('!<arch>\ndebian-binary');
    check(bytes.subarray(0, header.length).equals(header), 'Invalid Debian package header');
    if (destination !== undefined) await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
}

export async function verifyArtifact(
    image: string, revision: string, ref: string, policy: 'dual' | 'amd64' | 'arm64' | 'deb', destination?: string,
): Promise<void> {
    check(typeof image === 'string' && typeof revision === 'string' && typeof ref === 'string', 'Invalid release input');
    const match = /^cr\.holdenitdown\.net\/rfhold\/([a-z0-9]+(?:[._-][a-z0-9]+)*)@(sha256:[a-f0-9]{64})$/.exec(image);
    check(match && match[1].length <= 225, 'Invalid registry image');
    const [, repository, digest] = match;
    check(/^[a-f0-9]{40}$/.test(revision), 'Invalid source revision');
    const main = ref === 'refs/heads/main';
    check(main || (ref.length <= 138 && /^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(ref)), 'Invalid release ref');
    check(['dual', 'amd64', 'arm64', 'deb'].includes(policy), 'Invalid artifact policy');
    check(policy === 'deb' ? !main : destination === undefined, 'Invalid package request');
    const alias = main ? revision : ref.slice('refs/tags/'.length);
    await download(repository, `manifests/${alias}`, digest);
    const root = metadata(await download(repository, `manifests/${digest}`, digest));
    check(root.schemaVersion === 2, 'Unsupported manifest version');
    if (policy === 'deb') return verifyDeb(repository, root, revision, destination);

    const arches = policy === 'dual' ? ['amd64', 'arm64'] : [policy];
    check(typeof root.mediaType === 'string' && indexes.includes(root.mediaType) && Array.isArray(root.manifests) &&
        root.manifests.length === arches.length, 'Unexpected image index or platform count');
    for (const arch of arches) {
        const entries = root.manifests.filter(entry => platform(fields(entry).platform, arch));
        check(entries.length === 1, 'Index platform mismatch');
        const entry = descriptor(entries[0], manifests);
        const child = metadata(await download(repository, `manifests/${entry.digest}`, entry.digest, entry.size));
        check(child.schemaVersion === 2 && child.mediaType === entry.mediaType && Array.isArray(child.layers) &&
            child.artifactType === undefined, 'Invalid platform manifest');
        const config = descriptor(child.config, configs);
        const info = metadata(await download(repository, `blobs/${config.digest}`, config.digest, config.size));
        check(platform(info, arch), 'Config platform mismatch');
        check(fields(fields(info.config).Labels)[revisionKey] === revision, 'Image revision mismatch');
    }
}
