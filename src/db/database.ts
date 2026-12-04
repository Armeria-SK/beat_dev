import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type Migration = string | ((db: DatabaseSync) => void);

export interface OpenOptions {
  backupDir?: string;
}

const BACKUPS_KEPT = 3;

export function openDatabase(path: string, migrations: readonly Migration[], options: OpenOptions = {}): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const existed = path !== ':memory:' && existsSync(path);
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
      // 新しい 3 個だけ残す。順は名前の時刻印（ISO なので文字の順 = 時刻の順。ファイルの更新時刻は複製や復元で変わる）
      const stampOf = (name: string) => /^beat-v\d+-(.+)\.db$/.exec(name)?.[1];
      const old = readdirSync(options.backupDir).filter(name => stampOf(name)).sort((a, b) => stampOf(b)!.localeCompare(stampOf(a)!)).slice(BACKUPS_KEPT);
      for (const name of old) rmSync(join(options.backupDir, name), { force: true });
    }
    transaction(db, () => {
      for (let version = current; version < migrations.length; version++) {
        const migration = migrations[version]!;
        if (typeof migration === 'string') db.exec(migration); else migration(db);
        db.exec(`PRAGMA user_version = ${version + 1}`);
      }
    });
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
