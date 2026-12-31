import { readFileSync } from 'node:fs';
import { publicBaseline, resolveTarget, sha, validateImages, validatePins, type Pins } from './catalog';
import { candidate, locked, type Job } from './controller';
import { fingerprint } from './events';
import { checkBeamSpeakTag, checkPinsOnly, git, head, publishPins, remote } from './git';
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
    let publishAfterPreview: (() => string) | undefined;
    let images: Pins['images'] = {};
    const hetzner = job.target === 'beamspeak/prod';
    if (route) {
        const pins = automatic ? job.pins : JSON.parse(readFileSync(file, 'utf8'));
        if (!automatic && job.operation === 'preview' && pins.observed && !pins.revision && !hetzner) {
            validateImages(route, pins.images);
        } else {
            const baseline = !automatic && publicBaseline(route, pins);
            validatePins(baseline ? resolveTarget('beamspeak-server/pantheon').route! : route, pins);
            if (automatic && (fingerprint(pins) !== job.id || fingerprint(await candidate(route) ?? null) !== job.id)) throw Error('Superseded release');
            for (const [key, [, policy]] of Object.entries(route.artifacts)) {
                await verifyArtifact(pins.images[key], pins.revision, pins.ref, policy);
            }
        }
        if (automatic) {
            if (hetzner && readFileSync('/work/promoted', 'utf8') !== pins.images.image.split('@')[1]) throw Error('Missing GHCR promotion');
            const publish = () => publishPins(route, pins, () => {
                if (hetzner) checkBeamSpeakTag(pins.ref, readFileSync('/work/tag-object', 'utf8'));
                if (remote(route.repo).get(pins.ref) !== pins.revision) throw Error('Stale release');
            });
            if (process.env.DELIVERY_SECRETS_PROVIDER !== undefined) publishAfterPreview = publish;
            else commit = publish();
        }
        images = hetzner ? { image: pins.images.image.replace('cr.holdenitdown.net/', 'ghcr.io/') } : pins.images;
        console.log(JSON.stringify({ target: job.target, commit, images: pins.images, revision: pins.revision, ref: pins.ref }));
    } else if (automatic) throw Error('Manual only');
    const recheck = async (): Promise<void> => {
        if (automatic && hetzner) checkBeamSpeakTag(job.pins!.ref, readFileSync('/work/tag-object', 'utf8'));
        if (automatic && route && fingerprint(await candidate(route) ?? null) !== job.id) throw Error('Source changed');
        if (automatic) checkPinsOnly(commit, file);
        if (git('rev-parse', 'HEAD') !== commit || (!automatic && head() !== commit) || git('status', '--porcelain', '--untracked-files=no')) throw Error('Checkout changed');
    };
    await recheck();
    await runPulumi({ directory, project, stack, operation: job.operation, images, approval: job.approval, commit }, async () => {
        if (publishAfterPreview) {
            await recheck();
            commit = publishAfterPreview();
            console.log(JSON.stringify({ target: job.target, commit }));
        }
        await recheck();
    });
}

async function main(): Promise<void> {
    const job = JSON.parse(process.env.JOB!) as Job;
    await locked(job, () => execute(job), job.target === 'beamspeak/prod' && job.operation === 'release' ? 'resume' : 'single');
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
