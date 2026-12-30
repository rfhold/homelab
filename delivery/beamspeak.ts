import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { changed, resolveTarget, type Pins } from './catalog';
import { candidate, locked, type Job } from './controller';
import { fingerprint } from './events';
import { checkBeamSpeakTag, git, head, origin } from './git';
import { verifyArtifact } from './registry';

async function preparePromotion(job: Job): Promise<void> {
    const route = resolveTarget('beamspeak/prod').route!;
    if (job.operation !== 'release' || job.target !== route.target || process.env.TARGET !== route.target ||
        job.revision !== git('rev-parse', 'HEAD') || job.revision !== head() || !job.pins ||
        fingerprint(job.pins) !== job.id || fingerprint(await candidate(route) ?? null) !== job.id) throw Error('Invalid promotion');
    const current: Pins = JSON.parse(readFileSync('delivery/pins/beamspeak/prod.json', 'utf8'));
    changed(route, current, job.pins);
    const { ref, revision, images: { image } } = job.pins;
    const dir = mkdtempSync('/tmp/beamspeak-');
    try {
        process.env.GNUPGHOME = dir;
        execFileSync('gpg', ['--batch', '--no-autostart', '--import', '/signers/signing-key.asc'], { stdio: 'inherit' });
        git('init', '--bare', `${dir}/repo`);
        const repo = (...args: string[]): string => git('-C', `${dir}/repo`, ...args);
        repo('fetch', '--no-tags', `${origin}beamspeak.git`, `${ref}:${ref}`, 'refs/heads/main:refs/heads/main');
        if (repo('rev-parse', `${ref}^{commit}`) !== revision ||
            repo('for-each-ref', '--format=%(tag)', ref) !== ref.slice(10)) throw Error('Tag mismatch');
        repo('verify-tag', ref);
        repo('merge-base', '--is-ancestor', revision, 'refs/heads/main');
        await verifyArtifact(image, revision, ref, 'dual');
        await verifyArtifact(image, revision, 'refs/heads/main', 'dual');
        const object = repo('rev-parse', ref);
        checkBeamSpeakTag(ref, object);
        writeFileSync('/work/tag-object', object, { flag: 'wx' });
        writeFileSync('/work/revision', revision, { flag: 'wx' });
        writeFileSync('/work/digest', image.split('@')[1], { flag: 'wx' });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const job: Job = JSON.parse(process.env.JOB!);
locked(job, () => preparePromotion(job), 'verify').catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
