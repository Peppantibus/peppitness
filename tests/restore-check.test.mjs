import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Esegue lo script operativo contro Postgres in Docker usando solo dump sintetici.
test('ripristino con conteggi identici: valido, policy mancante ed errore SQL', async t => {
  const root = await mkdtemp(join(tmpdir(), 'peppitness-restore-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'backups', 'fixture')
  const script = join(root, 'scripts', 'restore-check.mjs')
  await mkdir(dir, { recursive: true })
  await mkdir(join(root, 'scripts'))
  await copyFile(new URL('../scripts/restore-check.mjs', import.meta.url), script)

  const schema = `
    create table public.exercises(id integer primary key);
    create table public.active_plans(owner_id integer references auth.users(id));
    alter table public.exercises enable row level security;
    alter table public.active_plans enable row level security;
    create policy exercises_select_own on public.exercises for select using (false);
  `
  async function restore(extraSql, expectedExit) {
    const files = []
    const dumps = [
      ['schema-auth.sql', 'create schema auth; create table auth.users(id integer primary key);'],
      ['schema.sql', schema + extraSql],
      ['data-auth.sql', 'insert into auth.users values (1);', { '"auth"."users"': 1 }],
      ['data-app.sql', 'insert into public.active_plans values (1);', { 'public.active_plans': 1, 'public.exercises': 0 }],
    ]
    for (const [file, sql, rows] of dumps) {
      await writeFile(join(dir, file), sql)
      files.push({ file, sha256: createHash('sha256').update(sql).digest('hex'), rows })
    }
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ files }))
    const run = spawnSync(process.execPath, [script, 'fixture'], { encoding: 'utf8' })
    assert.equal(run.status, expectedExit, run.stdout + run.stderr)
    return JSON.parse(await readFile(join(dir, 'restore-check.json'), 'utf8'))
  }

  const restored = await restore('', 0)
  assert.equal(restored.outcome, 'PASS')
  const missingPolicy = await restore('drop policy exercises_select_own on public.exercises;', 1)
  assert.equal(missingPolicy.outcome, 'FAIL')
  assert.deepEqual(missingPolicy.tables, restored.tables)
  assert.deepEqual(missingPolicy.mismatches, ['exercises_select_own'])
  const invalidSql = await restore('select 1 / 0;', 1)
  assert.equal(invalidSql.outcome, 'FAIL')
  assert.equal(invalidSql.errors['schema.sql'], 1)
})
