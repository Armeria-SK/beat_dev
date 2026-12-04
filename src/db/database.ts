import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export type Migration = string | ((db: DatabaseSync) => void);

export interface OpenOptions {
  backupDir?: string;
}

const BACKUPS_KEPT = 3;
const BACKUP = /^beat-v\d+-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)\.db$/;

// 新しい BACKUPS_KEPT 個（今書いたものを含む）だけ残す。順は名前の時刻印（ISO なので文字の順 = 時刻の順。更新時刻は複製や復元で変わる）。
// 書式が違う名前（手で付けた控え）には触らない。消せなくても（Windows で開かれている等）起動は止めない
function pruneBackups(dir: string, fresh: string): void {
  try {
    const stamp = (name: string) => BACKUP.exec(name)![1]!;
    const others = readdirSync(dir).filter(name => name !== fresh && BACKUP.test(name)).sort((a, b) => stamp(b).localeCompare(stamp(a)));
    for (const name of others.slice(BACKUPS_KEPT - 1)) {
      try { rmSync(join(dir, name), { force: true }); } catch { /* 次の起動でまた試す */ }
    }
  } catch { /* 控えの整理は起動より軽い */ }
}

export function openDatabase(path: string, migrations: readonly Migration[], options: OpenOptions = {}): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const existed = path !== ':memory:' && existsSync(path);
  let fresh: string | undefined;
  const db = new DatabaseSync(path, { defensive: true });
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON;');
    const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (current > migrations.length) throw new Error('Cannot open the database: its schema is newer than this app');
    if (existed && current < migrations.length && options.backupDir) {
      mkdirSync(options.backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = join(options.backupDir, `beat-v${current}-${stamp}.db`);
      db.prepare('VACUUM INTO ?').run(target);
      fresh = basename(target);
    }
    transaction(db, () => {
      for (let version = current; version < migrations.length; version++) {
        const migration = migrations[version]!;
        if (typeof migration === 'string') db.exec(migration); else migration(db);
        db.exec(`PRAGMA user_version = ${version + 1}`);
      }
    });
    if (fresh && options.backupDir) pruneBackups(options.backupDir, fresh);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT beat_nested' : 'BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec(nested ? 'RELEASE beat_nested' : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(nested ? 'ROLLBACK TO beat_nested; RELEASE beat_nested' : 'ROLLBACK');
    throw error;
  }
}
