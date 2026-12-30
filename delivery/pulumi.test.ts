import { deepEqual, throws } from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkCluster, checkPreview, readSessionFile, reviewPreview } from './pulumi';

test('session files preserve NATS line endings and are consumed once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delivery-'));
    try {
        const path = join(dir, 'example.creds');
        const text = 'example\nsecond line\n';
        writeFileSync(path, text, { mode: 0o400 });
        deepEqual(readSessionFile(path, 16384), text);
        deepEqual(existsSync(path), false);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

const old = `registry.example/app@sha256:${'1'.repeat(64)}`;
const image = `registry.example/app@sha256:${'2'.repeat(64)}`;
const target = { directory: 'programs/example', stack: 'prod', project: 'example', operation: 'release' as const, images: { image } };
const deployment = 'kubernetes:apps/v1:Deployment';
const imagePath = 'spec.template.spec.containers[0].image';

test('stack context must match the checked kubeconfig and trusted profile endpoints', () => {
    const server = 'https://api.example.test';
    const kube = { 'current-context': 'pantheon', contexts: [{ name: 'pantheon', context: { cluster: 'hosting' } }],
        clusters: [{ name: 'hosting', cluster: { server } }] };
    checkCluster(kube, 'pantheon', server);
    checkCluster(kube, 'pantheon', server, {}, 'pantheon');
    throws(() => checkCluster(kube, 'pantheon', server, {}, 'romulus'));
    throws(() => checkCluster(kube, 'pantheon', 'https://other.example.test'));
    throws(() => checkCluster(kube, 'romulus', server));
    kube.contexts.push({ name: 'romulus', context: { cluster: 'other' } });
    kube.clusters.push({ name: 'other', cluster: { server: 'https://other.example.test' } });
    throws(() => checkCluster(kube, 'pantheon', server));
    checkCluster(kube, 'pantheon', server, { romulus: 'https://other.example.test' });
});

function pod(ref: string) {
    return { spec: { replicas: 1, template: { spec: { containers: [{ name: 'app', image: ref, env: [{ name: 'SETTING', value: 'unchanged' }] }] } } } };
}

function update(project = target.project, type = deployment, name = 'app', before: unknown = pod(old), after: unknown = pod(image)) {
    const urn = `urn:pulumi:prod::${project}::${type}::${name}`;
    return { urn, op: 'update', oldState: { type, urn, inputs: before }, newState: { type, urn, inputs: after } };
}

function preview(...steps: Array<ReturnType<typeof update>>) {
    return { steps, changeSummary: { update: steps.filter(step => step.op === 'update').length } };
}

test('accepts only a pinned rollout or an idempotent replay and returns counts', () => {
    const value = { ...update(), detailedDiff: { [imagePath]: { kind: 'update' } } };
    deepEqual(checkPreview(target, preview(value)), { create: 0, update: 1 });
    deepEqual(checkPreview(target, preview({ ...value, op: 'same', oldState: value.newState })), { create: 0, update: 0 });
    throws(() => checkPreview({ ...target, images: { image: 'registry.example/app:latest' } }, preview(value)));
    throws(() => checkPreview({ ...target, images: { image, workerImage: image.replace('/app', '/worker') } }, preview(value)));
    throws(() => checkPreview({ ...target, images: { 'other:image': image } }, preview(value)));
});

test('BeamSpeak backup jobs can follow the server image without changing their schedule', () => {
    const project = 'beamspeak-server';
    const input = { ...target, project, stack: 'pantheon' };
    const job = (ref: string, schedule = '15 3 * * *') => ({ spec: { schedule, jobTemplate: pod(ref) } });
    const change = (step: ReturnType<typeof update>) => {
        step.urn = step.oldState.urn = step.newState.urn = step.urn.replace(':prod::', ':pantheon::');
        return step;
    };
    const server = change(update(project));
    const backup = (name: string, schedule?: string) => change(update(project, 'kubernetes:batch/v1:CronJob', name, job(old), job(image, schedule)));
    deepEqual(checkPreview(input, preview(server, backup('backup-accounts'), backup('backup-server'))), { create: 0, update: 3 });
    throws(() => checkPreview(input, preview(server, backup('backup-server', '* * * * *'))));
    throws(() => checkPreview(input, preview(server, backup('unrelated'))));
    throws(() => checkPreview(input, preview(backup('backup-server'))));
});

test('full-stack releases block provider, policy and credential changes alongside an image', () => {
    for (const [project, type] of [['homelab-mcp', 'pulumi:providers:kubernetes'],
        ['homelab-mcp', 'vault:ssh/secretBackendRole:SecretBackendRole'], ['artifacts', 'pulumi:index:Stash'],
        ['re-search', 'pulumi:index:Stash'], ['screenroom', 'kubernetes:core/v1:Secret']]) {
        const plan = preview(update(project), update(project, type, 'other'));
        throws(() => checkPreview({ ...target, project }, plan), /Unexpected infrastructure update/);
    }
});

test('rejects unapproved infrastructure changes alongside a valid image', () => {
    const replica = pod(image);
    replica.spec.replicas++;
    const env = pod(image);
    env.spec.template.spec.containers[0].env[0].value = 'sensitive';
    for (const after of [replica, env, pod(old), pod('registry.example/app:latest'), { ...pod(image), metadata: { labels: { app: 'other' } } }]) {
        throws(() => checkPreview(target, preview(update('example', deployment, 'app', pod(old), after))), /^Error: Unexpected Pulumi preview change$/);
    }
    throws(() => checkPreview(target, preview(update('example', deployment, 'app', pod(old.replace('/app', '/other'))))));
    throws(() => checkPreview(target, preview(update(), update('example', 'kubernetes:core/v1:Secret'))));
    const step = update();
    for (const extra of [{ replaceReasons: ['spec'] }, { newState: { ...step.newState, protect: true } },
        { detailedDiff: { 'spec.replicas': { kind: 'update' } } }, { detailedDiff: { [imagePath]: { kind: 'update-replace' } } }]) {
        throws(() => checkPreview(target, preview({ ...step, ...extra })));
    }
});

test('blocks malformed previews, other targets, omitted updates and unsafe operations even on manual up', () => {
    for (const operation of ['release', 'preview', 'up'] as const) {
        const input = { ...target, operation };
        for (const op of ['delete', 'replace', 'create-replacement', 'delete-replaced', 'discard', 'import', 'refresh', 'unknown']) {
            throws(() => checkPreview(input, preview({ ...update(), op })));
            throws(() => checkPreview(input, { ...preview(update()), changeSummary: { update: 1, [op]: 1 } }));
        }
        for (const invalid of [{}, preview(), preview(update('other')), { ...preview(update()), maybeCorrupt: true },
            { ...preview(update()), changeSummary: { update: 2 } }]) throws(() => checkPreview(input, invalid));
    }
    const create = { steps: [{ ...update(), op: 'create' }], changeSummary: { create: 1 } };
    throws(() => checkPreview(target, create));
    deepEqual(checkPreview({ ...target, operation: 'up', images: {} }, create), { create: 1, update: 0 });
});

test('accepts only the Artifacts CNPG image and rejects changing the database major', () => {
    const project = 'artifacts';
    const input = { ...target, project, images: { postgresImage: image } };
    const catalog = (ref: string, major = 18) => ({ spec: { images: [{ major, image: ref }] } });
    const value = (major: number) => preview(update(project, 'kubernetes:postgresql.cnpg.io/v1:ImageCatalog',
        'artifacts-postgres-images', catalog(old), catalog(image, major)));
    deepEqual(checkPreview(input, value(18)), { create: 0, update: 1 });
    throws(() => checkPreview(input, value(19)));
});

test('Screenroom service versions track the digest without permitting other telemetry changes', () => {
    const project = 'screenroom';
    const input = { ...target, project, images: { webImage: image } };
    const telemetry = (ref: string) => {
        const value = pod(ref);
        value.spec.template.spec.containers[0].env[0] = { name: 'OTEL_RESOURCE_ATTRIBUTES', value: `service.namespace=screenroom,service.version=${ref.split('@')[1]}` };
        return value;
    };
    const config = (ref: string, enabled = true) => ({ data: { 'screenroom-config.js': `window.__SCREENROOM_TELEMETRY__ = {"enabled":${enabled},"version":"${ref.split('@')[1]}"};\n` } });
    const web = (enabled: boolean) => update(project, 'kubernetes:core/v1:ConfigMap', 'screenroom-web-config', config(old), config(image, enabled));
    const step = update(project, deployment, 'worker', telemetry(old), telemetry(image));
    deepEqual(checkPreview(input, preview(step, web(true))), { create: 0, update: 2 });
    throws(() => checkPreview(input, preview(step, web(false))));
});

test('manual approval covers resource inputs and profile without disclosure', () => {
    const value = preview(update());
    const review = reviewPreview(value, ['profile-a']);
    deepEqual(JSON.stringify(review).includes('SETTING'), false);
    deepEqual(review.approval === reviewPreview(value, ['profile-b']).approval, false);
    deepEqual(review.approval === reviewPreview(preview(update('example', deployment, 'app', pod(old), pod(old))), ['profile-a']).approval, false);
});

test('public package migration allows inspection and blocks remote command changes on apply', () => {
    const input = { ...target, project: 'beamspeak', images: {} };
    const value = preview(update(input.project, 'command:remote:Command'));
    deepEqual(checkPreview({ ...input, operation: 'preview' }, value), { create: 0, update: 1 });
    throws(() => checkPreview({ ...input, operation: 'up' }, value));
    throws(() => checkPreview(input, value));
});

test('public release requires matching verified package copy and install with unchanged commands', () => {
    const input = { ...target, project: 'beamspeak', images: {}, packageHash: 'a'.repeat(64) };
    const source = { hash: 'b'.repeat(64), path: '/work/server.deb' };
    const next = { ...source, hash: input.packageHash };
    const copy = update(input.project, 'command:remote:CopyToRemote', 'package', { source }, { source: next });
    const install = (command: string) => update(input.project, 'command:remote:Command', 'install',
        { update: 'install', triggers: ['id', source] }, { update: command, triggers: ['id', next] });
    deepEqual(checkPreview(input, preview(copy, install('install'))), { create: 0, update: 2 });
    throws(() => checkPreview(input, preview(copy)));
    throws(() => checkPreview(input, preview(copy, install('other'))));
});
