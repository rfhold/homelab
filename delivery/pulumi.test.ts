import { deepEqual, throws } from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkCluster, checkPreview, environment, readSessionFile, reviewPreview } from './pulumi';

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

test('Transit requires the pinned profile, runner, key and session without a passphrase fallback', () => {
    const recall = { ...target, project: 'recall', directory: 'programs/recall' };
    const base = { DELIVERY_TARGET: 'recall/prod', DELIVERY_CLUSTER: 'pantheon', DELIVERY_PREFIX: 'delivery-recall-prod-',
        SERVICE_ACCOUNT: 'delivery-recall-prod-runner', PULUMI_BACKEND_URL: 's3://example' };
    const legacy = { config: { 'kubernetes:context': 'pantheon' }, encryptionsalt: 'synthetic' };
    const config = { config: legacy.config, secretsprovider: 'hashivault://pulumi', encryptedkey: 'wrapped' };
    const env = { ...base, DELIVERY_SECRETS_PROVIDER: config.secretsprovider, VAULT_TOKEN: 'ambient', VAULT_ADDR: 'https://other' };
    const result = environment(recall, config, '/home', env, (path, size) => {
        deepEqual([path, size], ['/var/run/secrets/openbao-ci/session/token', 4097]);
        return 'synthetic\n';
    });
    deepEqual([result.VAULT_TOKEN, result.VAULT_ADDR], ['synthetic', 'https://openbao.holdenitdown.net']);
    deepEqual(result.PULUMI_CONFIG_PASSPHRASE, undefined);
    deepEqual(environment(recall, legacy, '/home', { ...base, PULUMI_CONFIG_PASSPHRASE: 'old' }).PULUMI_CONFIG_PASSPHRASE, 'old');
    throws(() => environment(recall, config, '/home', base));
    for (const change of [{ SERVICE_ACCOUNT: 'default' }, { PULUMI_CONFIG_PASSPHRASE: 'old' },
        { DELIVERY_SECRETS_PROVIDER: 'hashivault://other' }, { DELIVERY_PREFIX: 'other' }]) {
        throws(() => environment(recall, config, '/home', { ...env, ...change }, () => 'synthetic'));
    }
    for (const wrong of [legacy, { ...config, encryptedkey: '' }, { ...config, encryptionsalt: 'mixed' },
        { ...config, secretsprovider: 'hashivault://other' }]) {
        throws(() => environment(recall, wrong, '/home', env, () => 'synthetic'));
    }
    for (const token of ['', 'a\nb', 'a'.repeat(4097)]) throws(() => environment(recall, config, '/home', env, () => token));
});
test('Transit reuses one administrator session only for MCP preview and omits NATS inputs', () => {
    for (const name of ['artifacts/prod', 're-search/preview', 're-search/prod', 'homelab-mcp/preview', 'homelab-mcp/prod']) {
        const [project, stack] = name.split('/');
        const input = { ...target, project, stack };
        const prefix = `delivery-${project}-${stack}-`;
        const admin = name === 'homelab-mcp/preview';
        const account = 'openbao-pulumi-admin-v1';
        const config = { config: { 'kubernetes:context': 'pantheon' }, encryptedkey: 'wrapped', secretsprovider: 'hashivault://pulumi' };
        const env = { DELIVERY_TARGET: name, DELIVERY_CLUSTER: 'pantheon', DELIVERY_PREFIX: prefix, PULUMI_BACKEND_URL: 's3://example',
            SERVICE_ACCOUNT: admin ? account : `${prefix}runner`, DELIVERY_SECRETS_PROVIDER: config.secretsprovider,
            PULUMI_NATS_CREDENTIALS: 'ambient', PULUMI_NATS_CREDENTIALS_FILE: 'ambient', BAO_TOKEN: 'ambient' };
        const reads: string[] = [];
        const result = environment(input, config, '/home', env, path => { reads.push(path); return 'synthetic\n'; });
        deepEqual(reads, ['/var/run/secrets/openbao-ci/session/token']);
        deepEqual([result.VAULT_ADDR, result.VAULT_TOKEN, result.BAO_TOKEN], ['https://openbao.holdenitdown.net', 'synthetic', admin ? 'synthetic' : undefined]);
        deepEqual([result.PULUMI_NATS_CREDENTIALS, result.PULUMI_NATS_CREDENTIALS_FILE], [undefined, undefined]);
        for (const wrong of ['default', admin ? `${prefix}runner` : account]) {
            throws(() => environment(input, config, '/home', { ...env, SERVICE_ACCOUNT: wrong }, () => 'synthetic'));
        }
        if (project === 'homelab-mcp') continue;
        const credentials = '-----BEGIN NATS USER JWT-----\n-----BEGIN USER NKEY SEED-----';
        const legacy = environment(input, { config: config.config }, '/home',
            { ...env, SERVICE_ACCOUNT: 'default', DELIVERY_SECRETS_PROVIDER: undefined }, path => {
                deepEqual(path, `/session/${project}-${stack}.creds`);
                return credentials;
            });
        deepEqual(legacy.PULUMI_NATS_CREDENTIALS, credentials);
    }
});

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

test('Transit requires the exact retained NATS Stash even for manual operations', () => {
    for (const project of ['artifacts', 're-search']) {
        const input = { ...target, project, operation: 'up' as const };
        const stash = { ...update(project, 'pulumi:index:Stash', 'nats-credentials'), op: 'same' };
        deepEqual(checkPreview(input, preview(stash), true), { create: 0, update: 0 });
        for (const plan of [preview(update(project)), preview(stash, stash), preview({ ...stash, op: 'create' }),
            preview({ ...stash, op: 'update' }), preview({ ...stash, urn: stash.urn + '-other' })]) {
            throws(() => checkPreview(input, plan, true), /unchanged NATS credential Stash/);
        }
    }
});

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

const server = (digit: string) => `ghcr.io/rfhold/beamspeak-server@sha256:${digit.repeat(64)}`;
const publicTarget = { ...target, directory: 'programs/beamspeak', project: 'beamspeak', images: { image: server('2') } };

function publicPreview(previous = server('1'), next = server('2')) {
    const same = previous === next;
    const steps = ['container-preflight', 'install'].map(name => {
        const install = name === 'install';
        const inputs = (ref: string): Record<string, unknown> => {
            const create = `${install ? '' : 'set -e\n'}bash -s -- '${ref}' <<'BEAMSPEAK_SCRIPT'\n${name}\nBEAMSPEAK_SCRIPT`;
            return { create, connection: { host: 'example' }, addPreviousOutputInEnv: false,
                ...(install ? { update: create, triggers: ['id', ref] } : {}) };
        };
        const urn = `urn:pulumi:prod::beamspeak::command:remote:Command::${name}`;
        const state = (ref: string) => ({ type: 'command:remote:Command', provider: 'command-provider', urn, inputs: inputs(ref) });
        const detailedDiff: Record<string, { kind: string }> = {};
        if (!same) {
            detailedDiff.create = { kind: 'update' };
            if (install) {
                detailedDiff.update = { kind: 'update' };
                detailedDiff['triggers[1]'] = { kind: 'update-replace' };
            }
        }
        return { urn, op: same ? 'same' : install ? 'replace' : 'update', oldState: state(previous), newState: state(next), detailedDiff };
    });
    return { steps, changeSummary: same ? { same: 2 } : { update: 1, replace: 1 } };
}

test('public BeamSpeak allows only the paired digest rollout and matching replay', () => {
    const value = publicPreview();
    deepEqual(checkPreview(publicTarget, value), { create: 0, update: 1, replace: 1 });
    deepEqual(checkPreview({ ...publicTarget, operation: 'preview' }, value), { create: 0, update: 1, replace: 1 });
    deepEqual(reviewPreview(value, []).changes.length, 2);
    throws(() => checkPreview({ ...publicTarget, operation: 'up' }, value));
    deepEqual(checkPreview(publicTarget, publicPreview(server('2'))), { create: 0, update: 0, replace: 0 });
    for (const invalid of [publicPreview(server('1'), server('1')), publicPreview(old), publicPreview(server('1'), server('3')),
        { ...value, steps: value.steps.slice(1) }, { ...value, steps: [...value.steps, value.steps[1]] },
        { ...value, steps: [value.steps[0], publicPreview(server('3')).steps[1]] },
        { ...value, steps: [value.steps[0], publicPreview(server('2')).steps[1]], changeSummary: { update: 1 } },
        { ...value, changeSummary: { update: 1 } }, { ...value, changeSummary: { update: 1, replace: 2 } }]) {
        throws(() => checkPreview(publicTarget, invalid));
    }
    const invalidPins: Record<string, string>[] = [{}, { image }, { image: server('2'), extra: image }, { 'beamspeak:image': server('2') }];
    for (const images of invalidPins) {
        throws(() => checkPreview({ ...publicTarget, images }, value));
    }
});

test('public BeamSpeak rejects command, connection, provider, trigger and infrastructure drift', () => {
    for (const index of [0, 1]) {
        for (const change of [{ create: 'other' }, { update: 'other' }, { connection: { host: 'other' } },
            { triggers: ['other', server('2')] }, { triggers: ['id', server('3')] }, { addPreviousOutputInEnv: true }]) {
            const value = publicPreview();
            Object.assign(value.steps[index].newState.inputs, change);
            throws(() => checkPreview(publicTarget, value));
        }
        const value = publicPreview();
        const step = value.steps[index];
        step.newState.provider = 'other';
        throws(() => checkPreview(publicTarget, value));
        step.oldState.provider = 'other';
        step.oldState.inputs.delete = step.newState.inputs.delete = 'remove';
        throws(() => checkPreview(publicTarget, value));
    }
    const value = publicPreview();
    const [prepare, install] = value.steps;
    for (const extra of [{ replaceReasons: ['connection'] }, { diffReasons: ['provider'] }, { op: 'create-replacement' },
        { urn: `${install.urn}-2` }, { newState: { ...install.newState, type: 'other' } },
        { detailedDiff: {} }, { detailedDiff: { ...install.detailedDiff, 'triggers[1]': { kind: 'update' } } },
        { detailedDiff: { ...install.detailedDiff, connection: { kind: 'update' } } }]) {
        throws(() => checkPreview(publicTarget, { ...value, steps: [prepare, { ...install, ...extra }] }));
    }
    for (const op of ['create', 'update', 'replace', 'delete']) {
        const other = { ...update('beamspeak', 'hcloud:index/server:Server'), op };
        throws(() => checkPreview(publicTarget, { steps: [...value.steps, other],
            changeSummary: { update: 1, replace: 1, [op]: ['update', 'replace'].includes(op) ? 2 : 1 } }));
    }
});

test('shared clusterless profile is exclusive to public BeamSpeak with both provider tokens', () => {
    const env = { DELIVERY_PREFIX: 'shared', DELIVERY_TARGET: 'beamspeak/prod', DELIVERY_CLUSTER: 'none',
        PULUMI_BACKEND_URL: 's3://example', HCLOUD_TOKEN: 'test-hcloud', CLOUDFLARE_API_TOKEN: 'test-cloudflare', KUBECONFIG: 'other' };
    const result = environment(publicTarget, {}, '/home', env);
    deepEqual(result.KUBECONFIG, '/dev/null');
    deepEqual(result.HCLOUD_TOKEN, env.HCLOUD_TOKEN);
    deepEqual(result.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_API_TOKEN);
    const transit = { ...env, DELIVERY_PREFIX: 'delivery-beamspeak-prod-', SERVICE_ACCOUNT: 'delivery-beamspeak-prod-runner',
        DELIVERY_SECRETS_PROVIDER: 'hashivault://pulumi' };
    const config = { secretsprovider: transit.DELIVERY_SECRETS_PROVIDER, encryptedkey: 'wrapped' };
    const session = environment(publicTarget, config, '/home', transit, () => 'test-token');
    deepEqual(session.KUBECONFIG, '/dev/null');
    deepEqual(session.VAULT_TOKEN, 'test-token');
    for (const change of [{ SERVICE_ACCOUNT: 'default' }, { DELIVERY_CLUSTER: 'pantheon' }, { PULUMI_CONFIG_PASSPHRASE: 'mixed' }]) {
        throws(() => environment(publicTarget, config, '/home', { ...transit, ...change }, () => 'test-token'));
    }
    for (const change of [{ DELIVERY_CLUSTER: 'pantheon' }, { HCLOUD_TOKEN: '' }, { CLOUDFLARE_API_TOKEN: ' ' },
        { PULUMI_BACKEND_URL: 'file:///other' }]) {
        throws(() => environment(publicTarget, {}, '/home', { ...env, ...change }));
    }
    throws(() => environment(target, {}, '/home', { ...env, DELIVERY_TARGET: 'example/prod' }));
    throws(() => environment({ ...publicTarget, stack: 'other' }, {}, '/home', { ...env, DELIVERY_TARGET: 'beamspeak/other' }));
    for (const key of ['kubernetes:context', 'kubernetes:cluster', 'kubernetes:kubeconfig']) {
        throws(() => environment(publicTarget, { config: { [key]: 'other' } }, '/home', env));
    }
});
