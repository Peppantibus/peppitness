// Prova di ripristino isolata (SA-02): ripristina un backup di backups/ in un
// container Postgres effimero, senza porte pubblicate e senza toccare il cloud,
// poi confronta i conteggi con il manifest. Uso: node scripts/restore-check.mjs [cartella]
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const base = join(root, 'backups')
const dirName = process.argv[2] ?? readdirSync(base).filter((n) => /^\d{8}-\d{6}$/.test(n)).sort().at(-1)
if (!dirName) { console.error('Nessun backup trovato.'); process.exit(1) }
const dir = join(base, dirName)
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
// Stessa immagine su due registri: il registro AWS limita i download anonimi (i runner GitHub condividono
// gli IP, «toomanyrequests» nella notte del 07/10), quindi più tentativi e poi Docker Hub.
const images = ['public.ecr.aws/supabase/postgres:17.6.1.166', 'supabase/postgres:17.6.1.166']
const name = `peppitness-restore-${Date.now()}`
const docker = (args, opts = {}) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts })
const pause = (seconds) => spawnSync(process.platform === 'win32' ? 'ping' : 'sleep', process.platform === 'win32' ? ['-n', String(seconds + 1), '127.0.0.1'] : [String(seconds)])
const result = { backup: dirName, startedAt: new Date().toISOString(), hashes: 'ok', errors: {}, tables: {}, mismatches: [], pullErrors: [] }
const started = Date.now()

function pullImage() {
  for (const candidate of images) {
    if (docker(['image', 'inspect', candidate]).status === 0) return candidate
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const pull = docker(['pull', '-q', candidate])
      if (pull.status === 0) return candidate
      result.pullErrors.push(`${candidate} (tentativo ${attempt}): ${(pull.stderr || '').trim().split('\n').at(-1)}`)
      if (attempt < 3) pause(15 * attempt)
    }
  }
  throw new Error(`download immagine non riuscito da nessun registro: ${result.pullErrors.at(-1)}`)
}

try {
  const dumpFiles = ['schema-auth.sql', 'schema.sql', 'data-auth.sql', 'data-app.sql']
  for (const file of dumpFiles) {
    const entry = manifest.files.find(f => f.file === file)
    if (!entry) throw new Error(`File assente nel manifest: ${file}`)
    const hash = createHash('sha256').update(readFileSync(join(dir, file))).digest('hex')
    if (hash !== entry.sha256) {
      result.hashes = `MISMATCH ${file}`
      throw new Error(`Hash errato: ${file}`)
    }
    if (file.startsWith('data-') && !Object.keys(entry.rows ?? {}).length) throw new Error(`Conteggi mancanti: ${file}`)
  }
  result.image = pullImage()
  const run = docker(['run', '-d', '--name', name, '-e', 'POSTGRES_PASSWORD=restore-test-only', result.image])
  if (run.status !== 0) throw new Error(`avvio container: ${run.stderr}`)
  let ready = false
  for (let i = 0; i < 60 && !ready; i += 1) {
    ready = docker(['exec', name, 'pg_isready', '-U', 'supabase_admin', '-h', '127.0.0.1']).status === 0
    if (!ready) spawnSync(process.platform === 'win32' ? 'ping' : 'sleep', process.platform === 'win32' ? ['-n', '3', '127.0.0.1'] : ['2'])
  }
  if (!ready) throw new Error('Postgres non pronto')
  function psql(step, args, input) {
    const run = docker(['exec', '-i', name, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres', ...args], { input })
    if (run.status !== 0) {
      result.errors[step] = 1
      result.errors[`${step}:first`] = (run.stderr || '').trim().split('\n').slice(-5)
      throw new Error(`Comando PostgreSQL fallito: ${step}`)
    }
    return run.stdout.trim()
  }

  function count(step, sql) {
    const value = psql(step, ['-At', '-c', sql])
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Conteggio non valido: ${step}`)
    return Number(value)
  }

  // L'immagine include uno schema auth parziale: va azzerato per ripristinare quello del backup.
  psql('preparazione', ['-q', '-c', 'drop schema if exists auth cascade'])
  for (const file of dumpFiles) {
    psql(file, ['-q'], readFileSync(join(dir, file), 'utf8'))
    result.errors[file] = 0
  }

  for (const f of manifest.files.filter((x) => x.rows)) {
    for (const [table, expected] of Object.entries(f.rows)) {
      if (!/^(?:"\w+"|\w+)\.(?:"\w+"|\w+)$/.test(table) || !Number.isSafeInteger(expected) || expected < 0) throw new Error('Conteggio non valido nel manifest')
      const got = count(table, `select count(*) from ${table}`)
      result.tables[table] = { expected, got }
      if (got !== expected) result.mismatches.push(table)
    }
  }
  const authRows = manifest.files.find(f => f.file === 'data-auth.sql').rows
  const expectedUsers = authRows['"auth"."users"'] ?? authRows['auth.users']
  if (!Number.isSafeInteger(expectedUsers)) throw new Error('Conteggio auth.users assente nel manifest')
  const checks = [
    ['rls_public', 0, "select count(*) from pg_tables where schemaname='public' and not rowsecurity"],
    ['exercises_select_own', 1, "select count(*) from pg_policies where schemaname='public' and tablename='exercises' and policyname='exercises_select_own' and cmd='SELECT'"],
    ['active_plans_owner_fk', 1, `select count(*) from pg_constraint c where c.conrelid='public.active_plans'::regclass
      and c.confrelid='auth.users'::regclass and c.contype='f' and c.convalidated
      and c.conkey=array[(select attnum from pg_attribute where attrelid=c.conrelid and attname='owner_id')]
      and c.confkey=array[(select attnum from pg_attribute where attrelid=c.confrelid and attname='id')]`],
    ['users', expectedUsers, 'select count(*) from auth.users'],
    ['fk_orphans_active_plans', 0, 'select count(*) from public.active_plans a left join auth.users u on u.id=a.owner_id where u.id is null'],
  ]
  result.checks = {}
  for (const [key, expected, sql] of checks) {
    result.checks[key] = count(key, sql)
    if (result.checks[key] !== expected) result.mismatches.push(key)
  }
} catch (error) {
  result.fatal = String(error.message ?? error)
} finally {
  docker(['rm', '-f', '-v', name])
}
result.seconds = Math.round((Date.now() - started) / 1000)
const ok = !result.fatal && result.hashes === 'ok' && result.mismatches.length === 0
result.outcome = ok ? 'PASS' : 'FAIL'
writeFileSync(join(dir, 'restore-check.json'), JSON.stringify(result, null, 2))
// A console solo i conteggi degli errori: le righe di errore possono contenere dati e i log
// di GitHub Actions sono pubblici. Il dettaglio resta in restore-check.json.
const errorCounts = Object.fromEntries(Object.entries(result.errors).filter(([k]) => !k.endsWith(':first')))
console.log(JSON.stringify({ outcome: result.outcome, image: result.image, pullErrors: result.pullErrors, hashes: result.hashes, errors: errorCounts, mismatches: result.mismatches, checks: result.checks, seconds: result.seconds, fatal: result.fatal }, null, 2))
process.exit(ok ? 0 : 1)
