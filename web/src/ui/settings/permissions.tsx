import { parsePermissionRule, type RuleList } from '../../../../src/tools/permission-rules.ts';
import { useT } from '../../i18n/index.ts';
import { updateAt, type Config } from '../../settings/model.ts';
import { RulesGroup } from './agent.tsx';
import { Group, ListField, Row, useSet } from './controls.tsx';

type Json = Record<string, any>;

export function ruleProblem(text: string): string | null {
  try { parsePermissionRule(text); return null; } catch (error) { return error instanceof Error ? error.message : String(error); }
}

const LISTS = [
  { list: 'allow', title: 'ui.set.perm.allow', desc: 'ui.set.perm.allowDesc', example: 'shell_run(git status *)' },
  { list: 'ask', title: 'ui.set.perm.ask', desc: 'ui.set.perm.askDesc', example: 'shell_run(npm publish *)' },
  { list: 'deny', title: 'ui.set.perm.deny', desc: 'ui.set.perm.denyDesc', example: 'file_read(~/.ssh)' },
] as const satisfies ReadonlyArray<{ list: RuleList; title: string; desc: string; example: string }>;

const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

export function PermissionsPanel() {
  const t = useT();
  const ctx = useSet();
  const permissions = (ctx.config.tools?.permissions ?? {}) as Json;
  const busy = ctx.busy !== null;
  return (
    <>
      <Group title={t('ui.set.perm.title')}>
        <p className="bt-meta" data-perm-desc>{t('ui.set.perm.desc')}</p>
        {LISTS.map(({ list, title, desc, example }) => {
          const k = `perm:${list}`;
          const items = textsOf(permissions[list]);
          return (
            <Row key={list} k={k} title={t(title)} desc={t(desc)}
              below={<ListField items={items} label={t(title)} placeholder={example} disabled={busy}
                onChange={next => {
                  const added = next.find(item => !items.includes(item));
                  const problem = added === undefined ? null : ruleProblem(added);
                  if (problem !== null) { ctx.fail(k, t('ui.set.perm.bad', problem)); return; }
                  void ctx.commit(k, c => updateAt(c, 'tools', { permissions: { ...((c.tools as Config).permissions as Json | undefined), [list]: next } }));
                }} />} />
          );
        })}
      </Group>
      <RulesGroup />
    </>
  );
}
