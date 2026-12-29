import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolveTarget, sha, validateImages, validatePins, type Pins } from './catalog';
import { candidate, locked, type Job } from './controller';
import { fingerprint } from './events';
import { checkPinsOnly, git, head, publishPins, remote } from './git';
import { verifyArtifact } from './registry';
import { runPulumi } from './pulumi';

async function execute(job: Job): Promise<void> {
    const { project, stack, route, directory, held } = resolveTarget(job.target);
    if (held || job.target !== process.env.TARGET || job.operation !== process.env.OPERATION ||
        !sha.test(job.revision) || job.revision !== git('rev-parse', 'HEAD')) throw Error('Target mismatch');
    const automatic = job.operation === 'release';
    const file = `delivery/pins/${job.target}.json`;
    if (!automatic && head() !== job.revision) throw Error('Target mismatch');
    let commit = job.revision;
    let images: Pins['images'] = {};
    let packageHash: string | undefined;
    if (route) {
        const pins = automatic ? job.pins : JSON.parse(readFileSync(file, 'utf8'));
        if (!automatic && job.operation === 'preview' && pins.observed && !pins.revision && !route.artifacts.serverPackage) {
            validateImages(route, pins.images);
        } else {
            validatePins(route, pins);
            if (automatic && (fingerprint(pins) !== job.id || fingerprint(await candidate(route) ?? null) !== job.id)) throw Error('Superseded release');
            for (const [key, [, policy]] of Object.entries(route.artifacts)) {
                const destination = policy === 'deb' ? '/work/server.deb' : undefined;
                await verifyArtifact(pins.images[key], pins.revision, pins.ref, policy, destination);
                if (destination) {
                    process.env.BEAMSPEAK_PACKAGE_FILE = destination;
                    packageHash = createHash('sha256').update(readFileSync(destination)).digest('hex');
                }
            }
        }
        if (automatic) {
            commit = publishPins(route, pins, () => {
                if (remote(route.repo).get(pins.ref) !== pins.revision) throw Error('Stale release');
            });
        }
        if (!route.artifacts.serverPackage) images = pins.images;
        console.log(JSON.stringify({ target: job.target, commit, images: pins.images, revision: pins.revision, ref: pins.ref }));
    } else if (automatic) throw Error('Manual only');
    const recheck = async (): Promise<void> => {
        if (automatic && route && fingerprint(await candidate(route) ?? null) !== job.id) throw Error('Source changed');
        if (automatic) checkPinsOnly(commit, file);
        if (git('rev-parse', 'HEAD') !== commit || (!automatic && head() !== commit) || git('status', '--porcelain', '--untracked-files=no')) throw Error('Checkout changed');
    };
    await recheck();
    await runPulumi({ directory, project, stack, operation: job.operation, images, packageHash, approval: job.approval, commit }, recheck);
}

async function main(): Promise<void> {
    const job = JSON.parse(process.env.JOB!) as Job;
    await locked(job, () => execute(job));
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
