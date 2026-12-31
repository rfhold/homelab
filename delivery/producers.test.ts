import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { parse } from 'yaml';
import { registry, routes } from './catalog';
import { publication } from './events';

const root = process.env.PRODUCER_ROOT;
const producerTest = root ? test : test.skip;
const prefix = 'pipelinesascode.tekton.dev/';
const revision = '1'.repeat(40);
type Param = { name: string; value: string };
type Task = { name: string; params?: Param[]; taskRef?: { name: string }; runAfter?: string[] };

for (const route of routes) {
    producerTest(`${route.pipeline} publishes the artifacts for ${route.target}`, () => {
        const text = readFileSync(join(root!, route.repo, '.tekton', `${route.pipeline}.yaml`), 'utf8');
        const { spec, metadata } = parse(text);
        expect(metadata.name).toBe(route.pipeline);
        if (route.repo === 'beamspeak') {
            expect(metadata.annotations[`${prefix}on-event`]).toBe('[push]');
            expect(metadata.annotations[`${prefix}on-target-branch`]).toBe('[main]');
            const checkout = spec.pipelineSpec.tasks.find((t: Task) => t.name === 'checkout').taskSpec;
            expect(checkout.volumes.map((v: any) => v.secret.secretName)).toContain('release-trusted-signers');
            expect(checkout.steps.at(-1).script).toContain('git verify-commit HEAD');
            expect(checkout.steps.at(-1).script).toContain('git rev-parse refs/remotes/origin/main');
            for (const arch of ['amd64', 'arm64']) {
                expect(spec.pipelineSpec.tasks.find((t: Task) => t.name === `build-${arch}`).runAfter).toEqual(['checkout']);
            }
        }
        const imports = metadata.annotations[`${prefix}task`] ?? '';
        expect(imports).not.toContain('/raw/commit/');
        for (const name of new Set<string>(spec.pipelineSpec.tasks.map((t: Task) => t.taskRef?.name))) {
            if (name?.startsWith('service-')) expect(imports).toContain(`https://git.holdenitdown.net/rfhold/homelab/raw/branch/main/src/components/tekton-tasks/${name}.yaml`);
        }
        expect(text).not.toMatch(/service-pulumi-up|openbao-pulumi-admin|tekton-cluster-kubeconfig|pulumi-credentials|pulumi (up|preview)|name: deploy-(preview|production)/);
        const tasks: Task[] = spec.pipelineSpec.tasks;
        const task = (name: string): Task => {
            const match = tasks.find(t => t.name === name);
            if (!match) throw Error(`Missing ${name}`);
            return match;
        };
        for (const t of tasks) for (const dependency of t.runAfter ?? []) task(dependency);
        for (const t of spec.taskRunSpecs ?? []) task(t.pipelineTaskName);
        const params = Object.fromEntries((spec.params ?? []).map((p: Param) => [p.name, p.value]));
        const substitute = (value: string): string => value.replace(/\$\(params\.([\w-]+)\)/g, (_, key) => params[key])
            .replace(/\{\{\s*CONTAINER_REGISTRY\s*\}\}/g, 'cr.holdenitdown.net').replace(/\{\{\s*repo_owner\s*\}\}/g, 'rfhold')
            .replace(/\{\{\s*repo_name\s*\}\}/g, route.repo);
        const results = spec.pipelineSpec.results.filter((r: Param) => r.name === 'published-images');
        expect(results).toHaveLength(1);
        expect(results[0].type ?? 'string').toBe('string');
        expect(results[0].value).toMatch(/^\$\(tasks\.[\w-]+\.results\.images\)$/);
        const digest = `@sha256:${'a'.repeat(64)}`;
        const expression = results[0].value === '$(tasks.report-images.results.images)' ? task('report-images').params![0].value : results[0].value;
        const value = expression.replace(/\$\(tasks\.([\w-]+)\.results\.([\w-]+)\)/g, (_: string, name: string, key: string) => {
            const source = task(name);
            const args = Object.fromEntries((source.params ?? []).map(p => [p.name, p.value]));
            if (source.taskRef?.name === 'service-promote-v1') {
                expect(key).toBe('images');
                const promoted = JSON.parse(substitute(args.images));
                return JSON.stringify(Object.fromEntries(promoted.map((image: { key: string; repository: string; platforms: string[] }) => {
                    expect(image.platforms).toEqual(route.artifacts[image.key][1] === 'dual' ? ['amd64', 'arm64'] : ['amd64']);
                    return [image.key, image.repository + digest];
                })));
            }
            expect(source.taskRef?.name).toBe('service-manifest-v1');
            expect(key).toBe('image');
            const repo = substitute(args.repository);
            const policy = Object.values(route.artifacts).find(([name]) => registry + name === repo)?.[1];
            const sources = JSON.parse(args.sources);
            expect(sources.map((s: { arch: string }) => s.arch)).toEqual(policy === 'dual' ? ['amd64', 'arm64'] : ['amd64']);
            for (const s of sources) {
                const build = task(/^\$\(tasks\.([\w-]+)\.results\.image\)$/.exec(s.image)![1]);
                const params = Object.fromEntries(build.params!.map(p => [p.name, p.value]));
                expect(substitute(params.repository)).toBe(repo);
                expect(params.arch).toBe(s.arch);
            }
            return repo + digest;
        });
        const url = `https://git.holdenitdown.net/rfhold/${route.repo}`;
        const ref = route.event === 'main' ? 'refs/heads/main' : 'refs/tags/v1.2.3';
        expect(publication(route, { metadata: {
            labels: { [`${prefix}repository`]: `pac-rfhold-${route.repo}`, [`${prefix}original-prname`]: metadata.name,
                [`${prefix}event-type`]: 'push', [`${prefix}sha`]: revision, 'app.kubernetes.io/managed-by': 'pipelinesascode.tekton.dev' },
            annotations: { [`${prefix}source-branch`]: ref, [`${prefix}sha`]: revision, [`${prefix}repo-url`]: url, [`${prefix}source-repo-url`]: url },
        }, status: { conditions: [{ type: 'Succeeded', status: 'True' }], results: [{ name: 'published-images', value }] } })?.revision).toBe(revision);
    });
}
