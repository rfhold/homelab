import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { changed, compareTags, registry, resolveTarget, routeFor, routes, validateImages, type Route } from './catalog';
import { fingerprint, latest, manual, publication } from './events';
import { requireIsolation, resources, transitRole, type Profile } from '../programs/tekton/delivery';
import { eligible, promotionReady, runnerAccount } from './controller';
import { checkPush } from './pre-receive';
import { checkBeamSpeakMain, checkPinsOnly, syncPinsOnly } from './git';
import { previewResult } from './pulumi';

test('failed preview preserves diagnostics without exposing plan data', () => {
    const output: string[] = [];
    const original = console.error;
    try {
        console.error = message => output.push(message);
        expect(() => previewResult(JSON.stringify({ diagnostics: [{ message: 'provider failed\n  reason' }], steps: ['private'] }), true)).toThrow('Pulumi preview failed');
        const token = 'synthetic-session';
        previewResult(JSON.stringify({ diagnostics: [{ message: `${token} ${Buffer.from(token).toString('base64')}` }] }), false, token);
        expect(output).toEqual(['provider failed\n  reason', '[redacted] [redacted]']);
    } finally { console.error = original; }
});

const revision = 'a'.repeat(40);

test('shared pilot references existing Tekton credentials and target-specific names', () => {
    const pilot = { ...profile, target: 'smarthome-mcp/preview', shared: true, backend: undefined, server: undefined };
    requireIsolation([pilot], false);
    expect(() => requireIsolation([pilot], true)).toThrow();
    const objects = resources(pilot) as any[];
    for (const object of objects) {
        expect(object.metadata.namespace).toBe('pipelines-as-code');
        expect(object.metadata.name.startsWith('delivery-smarthome-mcp-preview-')).toBeTrue();
    }
    const task = objects.find(o => o.kind === 'Task' && o.metadata.name.endsWith('-release'));
    expect(task.spec.steps.at(-1).envFrom.map((v: any) => v.secretRef.name)).toEqual(['pulumi-credentials', 'authentik-credentials']);
    expect(task.spec.volumes.flatMap((v: any) => v.secret?.secretName ?? [])).toEqual(['tekton-cluster-kubeconfig', 'git-pac-token']);
});
const main = 'refs/heads/main';
const tag = 'refs/tags/v1.2.3';
const route = routeFor('smarthome-mcp', main)!;
const profile: Profile = { target: route.target, operations: ['preview', 'up', 'release'],
    image: `${registry}general-ci@sha256:${'a'.repeat(64)}`, backend: 's3://example', cluster: 'pantheon', server: 'https://example' };

test('Recall Transit opt-in isolates the JWT and removes passphrase injection for every operation', () => {
    const pilot: Profile = { ...profile, target: 'recall/prod', shared: true, secretsProvider: 'hashivault://pulumi' };
    const role = 'delivery-recall-prod-transit';
    expect(transitRole(pilot)).toEqual({ roleName: role, runner: 'delivery-recall-prod-runner' });
    const tasks = (resources(pilot) as any[]).filter(object => object.kind === 'Task');
    expect(tasks).toHaveLength(3);
    for (const { spec } of tasks) {
        const [prepare, login, execute] = spec.steps;
        expect(login.ref.name).toBe('openbao-kubernetes-login');
        expect(login.params.map((p: any) => p.value)).toEqual([role, 'pulumi-transit', '2700']);
        expect(spec.volumes.find((v: any) => v.name === 'openbao-ci-jwt').projected.sources[0].serviceAccountToken.audience).toBe(role);
        expect(JSON.stringify(prepare)).not.toContain('openbao-ci');
        expect(JSON.stringify(execute)).not.toMatch(/PASSPHRASE|openbao-ci-jwt/);
        expect(execute.env.some((v: any) => v.value === '')).toBe(false);
        expect(execute.envFrom.map((v: any) => v.secretRef.name)).toEqual(['authentik-credentials']);
        expect(execute.env.filter((v: any) => v.valueFrom?.secretKeyRef).map((v: any) => v.name))
            .toEqual(['PULUMI_BACKEND_URL', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']);
    }
    for (const target of ['openbao/pantheon', 'beamspeak/prod']) {
        expect(() => resources({ ...pilot, target })).toThrow();
    }
    expect(() => resources({ ...pilot, shared: false })).toThrow();
});

test('only a shared NATS dispatcher with the target prefix can opt into a dedicated account', () => {
    const provider = 'hashivault://pulumi';
    expect(runnerAccount('re-search/prod', '')).toBe('runner');
    expect(runnerAccount('recall/prod', 'delivery-recall-prod-')).toBe('delivery-recall-prod-runner');
    expect(() => runnerAccount('re-search/prod', '', provider)).toThrow();
    expect(() => runnerAccount('re-search/prod', 'delivery-re-search-preview-', provider)).toThrow();
    expect(() => runnerAccount('re-search/prod', 'delivery-re-search-prod-', 'invalid')).toThrow();
    expect(() => runnerAccount('homelab-mcp/preview', 'delivery-homelab-mcp-preview-', provider)).toThrow();
});

test.each(['artifacts/prod', 're-search/preview', 're-search/prod', 'homelab-mcp/preview'])('%s opts into Transit without a new NATS or admin grant', target => {
    const legacy = { ...profile, shared: true, target };
    const pilot: Profile = { ...legacy, secretsProvider: 'hashivault://pulumi' };
    const admin = target === 'homelab-mcp/preview';
    const id = `delivery-${target.replace('/', '-')}`;
    const runner = admin ? 'openbao-pulumi-admin-v1' : `${id}-runner`;
    const login = admin ? runner : `${id}-transit`;
    expect(transitRole(pilot)).toEqual(admin ? undefined : { runner, roleName: login });
    const before: any[] = resources(legacy);
    const after: any[] = resources(pilot);
    const controller = (objects: any[]): string => objects.find(o => o.metadata.name === `${id}-controller`).data['controller.ts'];
    expect(controller(before)).toBe(readFileSync('delivery/controller.ts', 'utf8'));
    expect(controller(after)).toBe(controller(before));
    const dispatch = (objects: any[]): string => {
        const container = objects.find(o => o.kind === 'CronJob').spec.jobTemplate.spec.template.spec.containers[0];
        const env = Object.fromEntries(container.env.map((v: any) => [v.name, v.value]));
        return runnerAccount(env.TARGET, env.DELIVERY_PREFIX, env.DELIVERY_SECRETS_PROVIDER);
    };
    expect(dispatch(before)).toBe(admin ? runner : 'default');
    expect(dispatch(after)).toBe(runner);
    const changed = after.filter(item => !before.some(old => JSON.stringify(old) === JSON.stringify(item)));
    expect(changed.map(item => `${item.kind}/${item.metadata.name}`)).toEqual([
        ...admin ? [] : [`ServiceAccount/${runner}`, `RoleBinding/${runner}`, `RoleBinding/${id}-publications`, `CronJob/${id}-dispatcher`],
        ...profile.operations.map(op => `Task/${id}-${op}`),
    ]);
    if (!admin) {
        expect(changed[0].automountServiceAccountToken).toBeFalse();
        expect(changed[1].subjects.map((s: any) => s.name)).toEqual([runner]);
        expect(changed[2].subjects.map((s: any) => s.name)).toEqual([`${id}-dispatcher`, runner]);
        expect(JSON.stringify(before.find(o => o.kind === 'Task'))).toContain('openbao-nats-v1');
    }
    for (const { spec } of after.filter(o => o.kind === 'Task')) {
        expect(spec.steps.map((s: any) => s.name)).toEqual(['prepare', 'login', 'execute']);
        expect(JSON.stringify(spec)).not.toMatch(/nats-pipeline|openbao-nats-v1|PASSPHRASE/);
        expect(spec.volumes.find((v: any) => v.name === 'openbao-ci-jwt').projected.sources[0].serviceAccountToken.audience).toBe(login);
        expect(spec.steps[1].params.map((p: any) => p.value)).toEqual([login, admin ? 'openbao-pulumi-admin' : 'pulumi-transit', admin ? '1800' : '2700']);
        const execute = spec.steps[2];
        expect(execute.envFrom.map((v: any) => v.secretRef.name)).toEqual(['authentik-credentials']);
        expect(execute.env).toContainEqual({ name: 'DELIVERY_SECRETS_PROVIDER', value: 'hashivault://pulumi' });
        expect(execute.volumeMounts.some((v: any) => v.name === 'api')).toBeTrue();
    }
});

function run(r: Route) {
    const prefix = 'pipelinesascode.tekton.dev/';
    const url = `https://git.holdenitdown.net/rfhold/${r.repo}`;
    const images = Object.fromEntries(Object.entries(r.artifacts).map(([k, [name]]) => [k, `${registry}${name}@sha256:${'1'.repeat(64)}`]));
    return {
        metadata: { labels: { 'app.kubernetes.io/managed-by': 'pipelinesascode.tekton.dev', [`${prefix}repository`]: `pac-rfhold-${r.repo}`,
            [`${prefix}sha`]: revision, [`${prefix}original-prname`]: r.pipeline, [`${prefix}event-type`]: 'push' },
        annotations: { [`${prefix}repo-url`]: url, [`${prefix}source-repo-url`]: url, [`${prefix}sha`]: revision,
            [`${prefix}source-branch`]: r.event === 'main' ? main : tag } },
        status: { conditions: [{ type: 'Succeeded', status: 'True' }], results: [{ name: 'published-images', value: JSON.stringify(images) }] },
    };
}

test.each(['silverfish', 'recall'])('%s main publishes one dual-platform image to the shared Pantheon prod profile', repo => {
    const producer = routeFor(repo, main)!;
    expect(producer).toEqual({ repo, event: 'main', target: `${repo}/prod`,
        pipeline: repo, artifacts: { image: [repo, 'dual'] } });
    expect(routeFor(repo, tag)).toBeUndefined();
    expect(() => resolveTarget(`${repo}/preview`)).toThrow();
    const config = parse(readFileSync('programs/tekton/Pulumi.pantheon.yaml', 'utf8')).config;
    expect(config['tekton:git'].repositories.filter((name: string) => name === `rfhold/${repo}`)).toHaveLength(1);
    const profiles = config['tekton:deliveryProfiles'].filter((p: Profile) => p.target === producer.target);
    expect(profiles).toHaveLength(1);
    const operations = ['preview', 'up', 'release'];
    expect(profiles[0]).toMatchObject({ shared: true, cluster: 'pantheon', operations });
    const tasks = resources(profiles[0]).filter((o: any) => o.kind === 'Task');
    expect(tasks.map((o: any) => [o.metadata.namespace, o.metadata.name])).toEqual(
        operations.map(op => ['pipelines-as-code', `delivery-${repo}-prod-${op}`]));
});

test('each producer and ref resolves to one program, complete artifact set and isolated stack', () => {
    expect(new Set(routes.map(r => r.target)).size).toBe(19);
    for (const r of routes) {
        const { directory, project } = resolveTarget(r.target);
        expect(parse(readFileSync(`${directory}/Pulumi.yaml`, 'utf8')).name).toBe(project);
        const pins = publication(r, run(r))!;
        expect(routeFor(r.repo, pins.ref)?.target).toBe(r.upstream ?? r.target);
        expect(changed(r, pins, pins)).toBeFalse();
        expect(() => validateImages(r, {})).toThrow();
        expect(() => validateImages(r, { ...pins.images, extra: 'x' })).toThrow();
        expect(() => validateImages(r, { ...pins.images, [Object.keys(pins.images)[0]]: 'other:latest' })).toThrow();
        const observed = JSON.parse(readFileSync(`delivery/pins/${r.target}.json`, 'utf8'));
        validateImages(r, observed.images);
        if (r.target === 'beamspeak/prod' && observed.ref !== main) {
            expect(changed(r, observed, pins)).toBeTrue();
            expect(() => changed(r, observed, observed)).toThrow();
            expect(() => changed(r, { ...observed, revision }, pins)).toThrow();
            expect(() => changed(r, { ...observed, images: pins.images }, pins)).toThrow();
        } else if (observed.revision) expect(changed(r, observed, observed)).toBeFalse();
        else expect(() => changed(r, observed, pins)).toThrow();
    }
    expect(routeFor('screenroom', tag)).toBeUndefined();
    expect(routeFor('artifacts', tag)).toBeUndefined();
    expect(routeFor('waltr', `${tag}-rc1`)).toBeUndefined();
    expect(routeFor('beamspeak', main)?.target).toBe('beamspeak-server/pantheon');
    expect(routeFor('beamspeak', tag)).toBeUndefined();
    expect(routeFor('beamspeak', 'refs/tags/v0.1.0-7')).toBeUndefined();
    expect(resolveTarget('beamspeak/prod').held).toBeFalse();
    expect(routeFor('faktory', tag)?.artifacts.visualRendererImage[1]).toBe('amd64');
    expect(() => routeFor('inbox', main)).toThrow();
});

test('BeamSpeak promotion requires current main and healthy private delivery of identical pins', async () => {
    const producer = routeFor('beamspeak', main)!;
    const prod = resolveTarget('beamspeak/prod').route!;
    const build = run(producer);
    const pins = publication(producer, build)!;
    const legacy = { ref: 'refs/tags/v0.1.0', revision: '2eb164202c015ac6603e2a19f3ab36f6bcdcf469',
        images: { image: `${registry}beamspeak-server@sha256:2e3cf48663c0549b65514c513f1db66f2d0610f92710bd8fa600d53f7fbbb428` } };
    expect(changed(prod, legacy, pins)).toBeTrue();
    expect(changed(prod, legacy, { ...legacy, ref: main })).toBeFalse();
    expect(() => changed(prod, legacy, { ...legacy, ref: main, images: pins.images })).toThrow('Conflicting digests');
    expect(() => changed(prod, pins, legacy)).toThrow();
    expect(() => changed(prod, { ...legacy, revision }, pins)).toThrow();
    expect(latest(prod, [build], new Map([[main, revision]]))).toEqual(pins);
    const stale = 'b'.repeat(40);
    expect(latest(prod, [build], new Map([[main, stale]]))).toBeUndefined();
    expect(() => checkBeamSpeakMain(revision, () => `${stale}\t${main}`)).toThrow();
    checkBeamSpeakMain(revision, () => `${revision}\t${main}`);
    const data = { owner: '', release: fingerprint(pins), 'release-attempt': '' };
    const status = { observedGeneration: 2, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 };
    const get = async (path: string) => {
        if (path === '/api/v1/namespaces/pipelines-as-code/configmaps/delivery-beamspeak-server-pantheon-delivery-state') return { data };
        const name = path.split('/').pop();
        expect(path).toMatch(/^\/apis\/apps\/v1\/namespaces\/beamspeak-server\/deployments\/(accounts|server)$/);
        const container = { name, image: pins.images.image, readinessProbe: { httpGet: { path: '/' } } };
        return { metadata: { generation: 2 }, spec: { replicas: 1, template: { spec: { containers: [container] } } }, status };
    };
    expect(await promotionReady(pins, get)).toBeTrue();
    expect(await promotionReady({ ...pins, revision: stale }, get)).toBeFalse();
    const other = { ...pins, images: { image: pins.images.image.replace('1'.repeat(64), '2'.repeat(64)) } };
    expect(await promotionReady(other, get)).toBeFalse();
    data.owner = 'busy';
    expect(await promotionReady(pins, get)).toBeFalse();
    data.owner = '';
    data['release-attempt'] = fingerprint(pins);
    expect(await promotionReady(pins, get)).toBeFalse();
    data['release-attempt'] = '';
    status.readyReplicas = 0;
    expect(await promotionReady(pins, get)).toBeFalse();
    status.readyReplicas = 1;
    status.observedGeneration = 1;
    expect(await promotionReady(pins, get)).toBeFalse();
    status.observedGeneration = 2;
    data.release = fingerprint(other);
    expect(await promotionReady(other, get)).toBeFalse();
});

test('public BeamSpeak keeps GHCR credentials out of Pulumi and provider credentials out of promotion', () => {
    const publicProfile = { ...profile, shared: true, target: 'beamspeak/prod', cluster: 'none' };
    const tasks: any[] = resources(publicProfile).filter((o: any) => o.kind === 'Task');
    expect(tasks).toHaveLength(3);
    for (const { spec, metadata } of tasks) {
        expect(JSON.stringify(spec)).not.toContain('tekton-cluster-kubeconfig');
        const publish = spec.steps.filter((s: any) => s.volumeMounts.some((m: any) => m.name === 'ghcr'));
        expect(publish.map((s: any) => s.name)).toEqual(metadata.name.endsWith('-release') ? ['publish-ghcr'] : []);
        expect(spec.steps.filter((s: any) => s.envFrom).map((s: any) => s.name)).toEqual(['execute']);
        expect(spec.steps.at(-1).envFrom.map((s: any) => s.secretRef.name)).toEqual([
            'pulumi-credentials', 'delivery-beamspeak-prod-cloudflare', 'delivery-beamspeak-prod-hcloud',
        ]);
    }
    expect(() => resources({ ...publicProfile, cluster: 'pantheon' })).toThrow();
    const transit = { ...publicProfile, secretsProvider: 'hashivault://pulumi' as const };
    expect(transitRole(transit)?.runner).toBe('delivery-beamspeak-prod-runner');
    for (const { spec } of resources(transit).filter((o: any) => o.kind === 'Task') as any[]) {
        expect(spec.steps[1].params[0].value).toBe('delivery-beamspeak-prod-transit');
        expect(JSON.stringify(spec)).not.toMatch(/tekton-cluster-kubeconfig|PASSPHRASE/);
        expect(spec.steps.at(-1).envFrom.map((s: any) => s.secretRef.name)).toEqual([
            'delivery-beamspeak-prod-cloudflare', 'delivery-beamspeak-prod-hcloud',
        ]);
        expect(JSON.stringify(spec.steps.slice(2, -1))).not.toMatch(/openbao-ci|pulumi-credentials/);
    }
    expect(resolveTarget('hetzner-server/vpn').held).toBeTrue();
});

test('only registered maintained stacks; preserve dotted names and deny held projects', () => {
    for (const file of new Bun.Glob('programs/*/Pulumi.*.yaml').scanSync('.')) {
        const [, folder, stack] = /^programs\/(.+)\/Pulumi\.(.+)\.yaml$/.exec(file)!;
        const project = parse(readFileSync(`programs/${folder}/Pulumi.yaml`, 'utf8')).name;
        if (project === 'screenroom' && stack === 'prod') continue;
        expect(resolveTarget(`${project}/${stack}`).directory).toBe(`programs/${folder}`);
    }
    for (const target of ['codex-proxy/pantheon', 'backup/jupiter', 'inbox/preview', '../tekton/pantheon', 'screenroom/prod', 'recall-ci/pantheon', 'openbao/romulus']) {
        expect(() => resources({ ...profile, target })).toThrow();
    }
    expect(resolveTarget('openbao-secrets-canary/canary').project).toBe('openbao-secrets-canary');
    expect(() => resolveTarget('recall-ci/pantheon')).toThrow();
    expect(resolveTarget('openbao/romulus').held).toBeTrue();
    expect(() => resolveTarget('codex-proxy/pantheon')).toThrow();
    expect(resolveTarget('codex-proxy/prod').directory).toBe('programs/codex-proxy');
    expect(resources({ ...profile, target: 'codex-proxy/prod' }).length).toBeGreaterThan(0);
});

test('only successful runs for current source qualify; reject conflicts, stale releases and moved tags', () => {
    const refs = new Map([[main, revision]]);
    const valid = run(route);
    const pins = publication(route, valid)!;
    const other = run(route);
    other.status.results[0].value = other.status.results[0].value.replace('1'.repeat(64), '2'.repeat(64));
    expect(() => latest(route, [valid, other], refs)).toThrow();
    expect(latest(route, [valid, valid], refs)).toEqual(pins);
    expect(latest(route, [valid], new Map([[main, 'b'.repeat(40)]]))).toBeUndefined();
    other.status.conditions[0].status = 'False';
    expect(publication(route, other)).toBeUndefined();
    const wrong = run(route);
    wrong.metadata.annotations['pipelinesascode.tekton.dev/source-repo-url'] = 'https://example.org';
    expect(() => publication(route, wrong)).toThrow();
    const prod = routeFor(route.repo, tag)!;
    const current = { ...pins, ref: tag };
    expect(compareTags('refs/tags/v1.10.0', tag)).toBeGreaterThan(0);
    expect(() => changed(prod, current, { ...current, ref: 'refs/tags/v1.2.2' })).toThrow();
    expect(() => changed(prod, current, { ...current, revision: 'b'.repeat(40) })).toThrow();
});

test('manual approvals bind operation, target and revision', () => {
    const request = { target: route.target, revision, operation: 'up', requestId: 'release-42', approval: 'a'.repeat(64) };
    expect(manual(JSON.stringify(request), route.target, 'up', revision).requestId).toBe(request.requestId);
    expect(() => manual(JSON.stringify({ ...request, approval: undefined }), route.target, 'up', revision)).toThrow();
    for (const changes of [{ target: 'smarthome-mcp/prod' }, { revision: '0'.repeat(40) }, { operation: 'destroy' }, { args: '--target' }]) {
        expect(() => manual(JSON.stringify({ ...request, ...changes }), route.target, 'up', revision)).toThrow();
    }
});

test('server-side pin policy rejects cross-target files, extra commits, mode changes and arbitrary content', () => {
    const pins = publication(route, run(route))!;
    const next = 'c'.repeat(40);
    const input = `${revision} ${next} refs/heads/main\n`;
    const responses: Record<string, string> = {
        'rev-list': `${next} ${revision}`, 'diff-tree': `M\tdelivery/pins/${route.target}.json`, 'ls-tree': '100644 blob abc',
        show: JSON.stringify(pins, null, 2),
    };
    const read = (command: string, arg: string): string => command === 'show' && arg.startsWith(revision)
        ? JSON.stringify({ ...pins, revision: 'b'.repeat(40) }) : responses[command];
    checkPush(input, route.target, read);
    expect(() => checkPush(input, 'smarthome-mcp/prod', read)).toThrow();
    expect(() => checkPush(input + input, route.target, read)).toThrow();
    for (const [key, bad] of Object.entries({ 'rev-list': `${next} ${revision} ${next}`, 'diff-tree': `${responses['diff-tree']}\nM\tother`,
        'ls-tree': '120000 blob abc', show: JSON.stringify({ ...pins, extra: true }, null, 2) })) {
        expect(() => checkPush(input, route.target, (cmd, arg) => cmd === key ? bad : read(cmd, arg))).toThrow();
    }
});

test('Git conflict retries accept only unrelated pin commits descended from the checkout', () => {
    const path = 'delivery/pins/smarthome-mcp/preview.json';
    const calls: string[] = [];
    const simulate = (diff: string) => (command: string): string => {
        calls.push(command);
        return command === 'diff' ? diff : '';
    };
    syncPinsOnly(revision, path, simulate('delivery/pins/waltr/prod.json'));
    expect(calls).toEqual(['fetch', 'merge-base', 'diff', 'checkout']);
    calls.length = 0;
    checkPinsOnly(revision, path, simulate('delivery/pins/waltr/prod.json'));
    expect(calls).toEqual(['fetch', 'merge-base', 'diff']);
    for (const file of [path, 'delivery/catalog.ts', 'delivery/pins/waltr/prod.json\nprograms/tekton/index.ts']) {
        expect(() => syncPinsOnly(revision, path, simulate(file))).toThrow();
        expect(calls.at(-1)).toBe('diff');
    }
});

test('manual tasks have no writer and preview-only profiles cannot submit up', () => {
    expect(() => requireIsolation([profile], false)).toThrow();
    expect(() => resources({ ...profile, target: 'tekton/pantheon' })).toThrow();
    const objects: any[] = resources(profile);
    const tasks = objects.filter(o => o.kind === 'Task');
    expect(tasks.map(o => o.metadata.name)).toEqual(['preview', 'up', 'release']);
    for (const task of tasks) {
        expect(task.metadata.namespace).toBe('delivery-smarthome-mcp-preview');
        expect(task.spec.volumes.some((v: any) => v.secret?.secretName === 'pin-writer')).toBe(task.metadata.name === 'release');
        expect(task.spec.steps[0].volumeMounts.map((v: any) => v.name)).toEqual(['checkout', 'code']);
    }
    const preview: any[] = resources({ ...profile, operations: ['preview'] });
    expect(preview.filter(o => o.kind === 'Task').map(o => o.metadata.name)).toEqual(['preview']);
    expect(preview.some(o => o.metadata.namespace === 'pipelines-as-code')).toBeFalse();
});

test('failed apply with committed pins retries twice then stops; success deduplicates', () => {
    const pins = publication(route, run(route))!;
    const job = { operation: 'release' as const, id: 'release-a' };
    expect(changed(route, pins, pins)).toBeFalse();
    const failed = { 'release-attempt': job.id, failures: '1' };
    expect(eligible(failed, job)).toBeTrue();
    expect(eligible({ ...failed, failures: '2' }, job)).toBeTrue();
    expect(eligible({ ...failed, failures: '3' }, job)).toBeFalse();
    expect(eligible({ release: job.id }, job)).toBeFalse();
});

test('OpenBao identities use isolated namespace audiences', () => {
    for (const target of ['artifacts/prod', 'homelab-mcp/preview', 're-search/preview']) {
        const objects: any[] = resources({ ...profile, target });
        const task = objects.find(o => o.kind === 'Task');
        const volume = task.spec.volumes.find((v: any) => v.projected);
        expect(volume.projected.sources[0].serviceAccountToken.audience).toBe(task.metadata.namespace);
    }
});
