import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Checker } = require('../../modules/factory/checker');
const { Factory } = require('../../modules/factory/runner');
const { releaseAndWatch, buildManagerEntry } = require('../../modules/factory/release');
const { BuildManager } = require('../../modules/build-manager');
const { MANUAL_REVIEW, isReviewOnly } = require('../../modules/factory/review-gate');
const cli = path.resolve('bin/watchpost-factory');
let root, repo, base, candidate;
const ref = 'refs/heads/main';
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding:'utf8' }).trim();
function commit(contents, msg) { fs.writeFileSync(path.join(repo, 'file.txt'), contents); git('add','file.txt'); git('commit','-qm',msg); return git('rev-parse','HEAD'); }
function run(...args) { return spawnSync(process.execPath,[cli,...args],{encoding:'utf8'}); }
function review(expected = base, sha = candidate) {
    const result = run('review', repo, ref, expected, sha);
    return { code: result.status, ...JSON.parse(result.stdout) };
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-review-gate-'));
    repo = path.join(root,'sample'); fs.mkdirSync(repo);
    git('init','-q','-b','main');
    git('config','user.name','Test'); git('config','user.email','test@example.invalid'); git('config','core.hooksPath','/dev/null');
    git('remote','add','origin','git@github.com:endlessblink/rough-cut.git');
    base = commit('base\n','base');
    git('checkout','-qb','candidate');
    candidate = commit('candidate\n','candidate');
    git('checkout','-q','main');
});
afterEach(() => fs.rmSync(root, { recursive:true, force:true }));

describe('Rough Cut manual review boundary', () => {
    it('uses the real review CLI and never advances the checked out destination', () => {
        const result = review();
        expect(result).toMatchObject({ code: 0, status: 'ready-for-human-review', canAdvanceDestination:false,
            base, candidate, observed:base, applicationTests:'not run by this command', structuralChecks:{whitespace:'passed'} });
        expect(git('rev-parse',ref)).toBe(base);
        expect(git('status','--porcelain')).toBe('');
    });
    it('fails closed on destination drift, duplicates, non-based and red diffs', () => {
        const newTip = commit('new base\n','drift');
        expect(review()).toMatchObject({ code:1,status:'destination-drift',observed:newTip });
        expect(review(newTip,newTip)).toMatchObject({ code:1,status:'already-contained' });
        expect(review(newTip,candidate)).toMatchObject({ code:1,status:'candidate-not-based-on-destination' });
        git('checkout','-qb','red');
        const red = commit('red \n','red');
        git('checkout','-q','main');
        expect(review(newTip,red)).toMatchObject({ code:1,status:'structural-check-failed',structuralChecks:{whitespace:'failed'} });
        expect(git('rev-parse',ref)).toBe(newTip);
    });
    it('blocks legacy runner, join, direct release and Build Manager registration before they touch the repo', async () => {
        const identity = { project:'alias', repo, settings:{name:'renamed'} };
        expect(isReviewOnly(identity)).toBe(true);
        // A local UI approval record does not bypass this guard; it runs before DB lookup.
        expect(() => Checker.prototype.join.call(identity, 1)).toThrow(MANUAL_REVIEW);
        expect(() => new Factory(identity)).toThrow(MANUAL_REVIEW);
        expect(() => buildManagerEntry(identity.settings,repo)).toThrow(MANUAL_REVIEW);
        expect(await releaseAndWatch(identity)).toEqual({result:'blocked',detail:MANUAL_REVIEW});
        const check = {name:'fixture',argv:[process.execPath,'-e','process.exit(0)'],timeoutSeconds:3};
        const configPath = path.join(root,'projects.json');
        fs.writeFileSync(configPath,JSON.stringify({projects:[{id:'alias',repo,mode:'release',quick:[check],full:[check],deploy:[check]}]}));
        const manager = new BuildManager({configPath,stateDir:path.join(root,'builds')});
        try {
            expect(manager.projects.size).toBe(0);
            expect(() => manager.submit({project:'alias',sha:base})).toThrow(/registered project/);
        } finally { manager.db.close(); }
        const calls=[];
        await BuildManager.prototype.promote.call({ finish: (...args) => calls.push(args) }, {id:1}, {id:'another-alias',repo});
        expect(calls).toEqual([[1,'failed',MANUAL_REVIEW]]);
        await expect(BuildManager.prototype.command.call({ projects:new Map([['another-alias',{id:'another-alias',repo}]]) },
            {project:'another-alias'}, 'deploy', check, 1)).rejects.toThrow(MANUAL_REVIEW);
        expect(git('rev-parse',ref)).toBe(base);
    });
});
